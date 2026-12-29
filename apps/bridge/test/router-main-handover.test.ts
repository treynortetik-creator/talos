import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { pgidOf } from '../src/hub/server.ts'
import type { Notification } from '../src/notify.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { BridgeStopping } from '../src/stopping.ts'
import { readInbound, workerStoreOf } from '../src/tools/read-inbound.ts'
import { type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// the waits of one test (the harness, a restart's hand-over) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

async function hub() {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  return h
}

const note = (id: string, kind = 'owner'): Notification => ({
  content: 'Book it',
  meta: { message_id: id, thread_id: 'trip', kind } as Notification['meta'],
})

/** A route already past its deadline, as after a bridge that was down for a while. */
function seed(hh: Harness, n: Notification) {
  const store = workerStoreOf(hh.bridge.ctx)
  const now = Date.now()
  store.addRoute({
    message_id: n.meta.message_id as string,
    thread_id: 'trip',
    notification: n,
    woke_at: now - 60_000,
    deadline_at: now - 1,
    cold: false,
  })
  return store
}

/** An emit main's side never finishes until the test says so. */
function held() {
  const got: Notification[] = []
  let release: (e?: Error) => void = () => {}
  const gate = new Promise<void>((res, rej) => {
    release = (e) => (e ? rej(e) : res())
  })
  gate.catch(() => {})
  return {
    got,
    release,
    emit: async (n: Notification) => {
      got.push(n)
      await gate
    },
  }
}

function recorder() {
  const got: Notification[] = []
  return { got, emit: async (n: Notification) => void got.push(n) }
}

describe('BSUP-4: a fallback to main that a restart cut short', () => {
  test('(d) a card decision cut off mid hand-over is ended once at the next start, never redelivered', async () => {
    const hh = await hub()
    const n = note('m-d', 'card_action')
    ;(n.meta as Record<string, unknown>).card_id = 'card-d'
    const store = seed(hh, n)
    const ended: string[] = []
    const before = held()
    const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store, onCardUndelivered: (id) => ended.push(id) })
    a.resume() // past its deadline: parked for the owner
    await waitFor(() => store.offer('m-d') !== undefined, 4000, 'parked')
    void a.offers.take(['m-d']).catch(() => {}) // the owner taps Have Main take it
    await waitFor(() => before.got.length === 1, 4000, 'the hand-over began')
    a.close()
    before.release(new BridgeStopping()) // stopping: not delivered, nobody ends the card (as today)
    await sleep(50)
    expect(ended).toEqual([]) // the stopping bridge does not end it
    const after = recorder()
    const told: unknown[] = []
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, {
      store,
      onCardUndelivered: (id, t) => {
        ended.push(id)
        told.push(t)
      },
    })
    b.resume()
    b.resume()
    // timing-ok: negative window: a decision is never replayed to main
    await sleep(150)
    expect(after.got).toHaveLength(0) // a decision is never replayed to main
    expect(ended).toEqual(['card-d'])
    expect(told).toEqual(['unknown'])
    expect(store.pendingMainHandovers()).toHaveLength(0)
    b.close()
  })

  test('(h) the process died after main took the message and before that was recorded: main gets it once, and the owner is asked', async () => {
    const hh = await hub()
    const id = 'm_fallback_once'
    const store = seed(hh, { content: 'Book it', meta: { ...note(id, 'text').meta, trust: 'owner' } as never })
    const main = recorder()
    const before = new ThreadRouter(hh.bridge.ctx, main.emit, { store })
    const end = store.endMainHandover.bind(store)
    before.resume()
    await waitFor(() => store.offer(id) !== undefined, 4000, 'parked')
    store.endMainHandover = () => {} // it dies right here
    await before.offers.take([id]) // the owner taps Have Main take it
    expect(main.got).toHaveLength(1)
    before.close()
    store.endMainHandover = end
    const asked = () =>
      hh.bridge.ctx.store
        .page({ thread_id: 'trip', limit: 50 })
        .messages.filter((m) => m.author === 'system' && m.text?.includes("can't tell"))
        .map((m) => m.text)
    for (let start = 0; start < 2; start++) {
      const after = new ThreadRouter(hh.bridge.ctx, main.emit, { store })
      after.resume()
      await waitFor(() => store.pendingMainHandovers().length === 0, 4000, 'asked')
      // timing-ok: negative window: main never gets it again
      await sleep(100)
      after.close()
    }
    expect(main.got.map((n) => n.meta.message_id)).toEqual([id])
    expect(asked()).toEqual([
      'Talos restarted and can\'t tell if your agent got this: "Book it". If nothing happens, tell your agent again.',
    ])
  })

  /** The hand-over of a seeded message begins and a stop cuts it: main's claim and the hand-over row are left. */
  async function cutShort(hh: Harness, store: ReturnType<typeof seed>) {
    const cut = held()
    const a = new ThreadRouter(hh.bridge.ctx, cut.emit, { store })
    a.resume()
    await waitFor(() => cut.got.length === 1, 4000, 'the hand-over began')
    a.close()
    cut.release(new BridgeStopping())
  }
  /** `count` starts whose hand-over fails for a reason of its own, each stopped after its one try. */
  async function failedStarts(hh: Harness, store: ReturnType<typeof seed>, count: number) {
    let tries = 0
    for (let start = 1; start <= count; start++) {
      const b = new ThreadRouter(
        hh.bridge.ctx,
        async () => {
          tries++
          throw new Error('main is gone')
        },
        { store },
      )
      b.resume()
      await waitFor(() => tries === start, 4000, `start ${start} tried`)
      await sleep(30)
      b.close()
    }
  }
  const notHanded = (hh: Harness) =>
    hh.bridge.ctx.store
      .page({ thread_id: 'trip', limit: 50 })
      .messages.filter((m) => m.author === 'system' && m.text?.includes('could not be handed to the main session'))
      .map((m) => m.text)

  test("(i) an owner's message is kept however many starts fail, the owner is told once, and main gets it when it can", async () => {
    const hh = await hub()
    const store = seed(hh, note('m-i'))
    await cutShort(hh, store)
    await failedStarts(hh, store, 2)
    expect(notHanded(hh)).toEqual([]) // not at the first failures
    await failedStarts(hh, store, 1)
    expect(store.pendingMainHandovers().map((r) => r.message_id)).toEqual(['m-i']) // never given up
    await failedStarts(hh, store, 3)
    expect(notHanded(hh)).toEqual([
      'A message could not be handed to the main session yet. Talos keeps trying by itself, so you do not need to send it again.',
    ])
    const after = recorder()
    const c = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    c.resume()
    await waitFor(() => after.got.length === 1, 4000, 'main got it')
    await waitFor(() => store.pendingMainHandovers().length === 0, 4000, 'recorded')
    c.resume()
    // timing-ok: negative window: main gets it exactly once
    await sleep(100)
    expect(after.got.map((n) => n.meta.message_id)).toEqual(['m-i'])
    c.close()
  })
})

/** workers.json as the desktop supervisor writes it: the thread's session is live, so route() sends to the worker. */
function liveWorker(hh: Harness) {
  writeFileSync(
    join(hh.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: pgidOf(process.pid) as number,
          cwd: hh.home,
          error: null,
        },
      },
    }),
  )
}

const ownerNote = (id: string): Notification => {
  const n = note(id, 'text')
  ;(n.meta as Record<string, unknown>).trust = 'owner'
  return n
}

test("(d) a stop during this path's hand-over, then a restart and the relay replay: main gets it once", async () => {
  const hh = await hub()
  liveWorker(hh)
  const store = workerStoreOf(hh.bridge.ctx)
  const n = ownerNote('m-3d')
  const before = held()
  const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store })
  await a.route(n) // armed, unclaimed
  await a.route(n) // the relay replays the frame: nothing happens
  expect(before.got).toHaveLength(0)
  a.offers.park(store.route('m-3d') as never, 'deadline') // the deadline passes: parked for the owner
  const replay = a.offers.take(['m-3d']).catch(() => {}) // and the owner taps Have Main take it
  await waitFor(() => before.got.length === 1, 4000, 'the hand-over began')
  expect(store.pendingMainHandovers()).toHaveLength(1) // the claim and its intent row were written together
  a.close()
  before.release(new BridgeStopping())
  await replay
  const after = recorder()
  const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
  b.resume() // the row left behind: main gets it
  await waitFor(() => after.got.length === 1, 4000, 'main got it after the restart')
  await b.route(n) // the relay replays the frame the bridge never finished: main holds it, nothing more
  // timing-ok: negative window: the replayed frame reaches main once, nothing more
  await sleep(100)
  expect(after.got).toHaveLength(1)
  expect(readInbound(hh.bridge.ctx, 'trip').messages).toHaveLength(0)
  b.close()
})

describe('dedicated sessions turned off while a routed message is replayed', () => {
  async function setup1061() {
    const hh = await hub()
    liveWorker(hh)
    const ctx = hh.bridge.ctx
    const main = recorder()
    const router = new ThreadRouter(ctx, main.emit)
    const { DedicatedConfig, newId } = await import('@talos-app/protocol')
    const disable = () => ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
    return { ctx, main, router, disable, id: newId('m') }
  }

  test('a replay after disabling dedicated sessions respects the worker’s claim', async () => {
    const { ctx, main, router, disable, id } = await setup1061()
    const n = ownerNote(id)
    try {
      await router.route(n)
      expect(readInbound(ctx, 'trip').messages.map((m) => m.meta.message_id)).toEqual([id])
      disable()
      expect(router.decide(n).to).toBe('main')
      await router.route(n)
      expect(main.got.map((m) => m.meta.message_id)).toEqual([])
    } finally {
      router.close()
    }
  })
})

describe('a hand-over whose recovery row cannot be written', () => {
  /** A hub on a fake clock with one overdue route, and a database that refuses every `main_handover` insert until `heal()`. */
  async function refusing(n: Notification) {
    const hh = await hub()
    const store = seed(hh, n)
    const { db } = hh.bridge.ctx.store
    db.exec(
      "CREATE TEMP TRIGGER fail_intent BEFORE INSERT ON main_handover BEGIN SELECT RAISE(ABORT, 'intent write failed'); END",
    )
    const { fakeClock } = await import('@talos-app/testkit')
    const clock = fakeClock(new Date().toISOString())
    const ctx = { ...hh.bridge.ctx, clock }
    return { store, clock, ctx, heal: () => db.exec('DROP TRIGGER fail_intent') }
  }
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
  const ids = (got: Notification[]) => got.map((m) => m.meta.message_id)
  /** Lets the timers and looks of a router run until `done`, then a little longer (nothing may come twice). */
  async function run(clock: { advance(ms: number): void }, done: () => boolean) {
    for (let i = 0, after = 0; i < 200 && after < 20; i++) {
      clock.advance(1_000)
      await turn()
      if (done()) after++
    }
  }

  test('an overdue route is not claimed or handed over without its row, and the next start hands it over once', async () => {
    const id = 'm-recover'
    const { store, clock, ctx, heal } = await refusing(note(id))
    const blocked = held()
    const first = new ThreadRouter(ctx, blocked.emit, { store })
    first.resume()
    clock.advance(0)
    await turn()
    expect(store.claimedBy(id)).toBeUndefined()
    expect(blocked.got).toHaveLength(0)
    first.close()
    blocked.release(new BridgeStopping())
    heal()
    const after = recorder()
    const second = new ThreadRouter(ctx, after.emit, { store })
    try {
      second.resume()
      await run(clock, () => after.got.length > 0)
      expect(ids(after.got)).toEqual([id])
      expect(store.pendingMainHandovers()).toHaveLength(0)
    } finally {
      second.close()
    }
  })
})
