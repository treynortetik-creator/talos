// BSUP-4: a route the router claimed for main and was handing over when the bridge stopped must reach main on the next start,
// once. Real hub bridge for the context and the store; two routers over the same store play "before" and "after" a restart.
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
import { undoOn } from './undo-on.ts'

undoOn()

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
  test('(a) stopped after the claim and the hand-over began, main never got it: the next start hands it over once', async () => {
    const hh = await hub()
    const store = seed(hh, note('m-a'))
    const before = held()
    const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store })
    a.resume() // past its deadline: fires now
    await waitFor(() => before.got.length === 1, 4000, 'the hand-over began')
    expect(store.claimedBy('m-a')).toBe('main')
    a.close() // the bridge stops; the emit is cut off
    before.release(new BridgeStopping())
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    await waitFor(() => after.got.length === 1, 4000, 'main got it after the restart')
    expect(after.got[0]?.meta).toMatchObject({ message_id: 'm-a', routed: 'fallback', reason: 'worker_unavailable' })
    b.resume()
    // timing-ok: negative window: the hand-over is never made twice
    await sleep(100)
    expect(after.got).toHaveLength(1) // never twice, and a third start does not either
    const c = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    c.resume()
    // timing-ok: negative window: a third start does not hand it over again
    await sleep(100)
    expect(after.got).toHaveLength(1)
    for (const r of [a, b, c]) r.close()
  })

  test('(b) main already got it before the stop: the next start does not hand it over again', async () => {
    const hh = await hub()
    const store = seed(hh, note('m-b'))
    const before = recorder()
    const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store })
    a.resume()
    await waitFor(
      () => before.got.length === 1 && store.pendingMainHandovers().length === 0,
      4000,
      'delivered and recorded',
    )
    a.close()
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    // timing-ok: negative window: main already got it, so nothing is handed over
    await sleep(150)
    expect(after.got).toHaveLength(0)
    b.close()
  })

  test('(c) a graceful stop before the hand-over began: the claim goes back and the next start routes it as before', async () => {
    const hh = await hub()
    const store = seed(hh, note('m-c'))
    // the claim is taken (what claimForMain does) and the bridge closes before the hand-over: the claim is given back
    const a = new ThreadRouter(hh.bridge.ctx, recorder().emit, { store })
    ;(a as unknown as { claimForMain(id: string): boolean }).claimForMain('m-c')
    expect(store.claimedBy('m-c')).toBe('main')
    a.close()
    expect(store.claimedBy('m-c')).toBeUndefined()
    expect(store.allUnclaimed().map((r) => r.message_id)).toEqual(['m-c'])
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume() // re-armed, past its deadline: falls back once
    await waitFor(() => after.got.length === 1, 4000, 'fell back')
    // timing-ok: negative window: the fallback happens once
    await sleep(100)
    expect(after.got).toHaveLength(1)
    b.close()
  })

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

  test('(d2) a card decision main cannot be told about is ended once, and not redelivered later', async () => {
    const hh = await hub()
    const n = note('m-d2', 'card_action')
    ;(n.meta as Record<string, unknown>).card_id = 'card-d2'
    const store = seed(hh, n)
    const ended: string[] = []
    const a = new ThreadRouter(
      hh.bridge.ctx,
      async () => {
        throw new Error('main is gone')
      },
      { store, onCardUndelivered: (id) => ended.push(id) },
    )
    a.resume()
    await waitFor(() => store.offer('m-d2') !== undefined, 4000, 'parked')
    void a.offers.take(['m-d2']).catch(() => {}) // the owner taps Have Main take it
    await waitFor(() => ended.length === 1, 4000, 'the card ended')
    a.close()
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store, onCardUndelivered: (id) => ended.push(id) })
    b.resume()
    // timing-ok: negative window: a decision main cannot be told about is not redelivered
    await sleep(150)
    expect(after.got).toHaveLength(0)
    expect(store.pendingMainHandovers()).toHaveLength(0)
    expect(ended).toEqual(['card-d2'])
    b.close()
  })

  test('(e) main got it but the bridge died before the record was written: main gets it a second time (nothing dedupes)', async () => {
    const hh = await hub()
    const store = seed(hh, note('m-e'))
    // the death between the two: the intent row is never cleared
    store.endMainHandover = () => {}
    const before = recorder()
    const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store })
    a.resume()
    await waitFor(() => before.got.length === 1, 4000, 'main got it')
    await sleep(50)
    a.close()
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    await waitFor(() => after.got.length === 1, 4000, 'handed over again')
    // a duplicate, not a loss: main has no check for a repeated message id (see the comment at the record in router.ts)
    expect(before.got[0]?.meta.message_id).toBe('m-e')
    expect(after.got[0]?.meta.message_id).toBe('m-e')
    b.close()
  })

  test('(f) an old database: main claims with no intent row are never redelivered by a start', async () => {
    const hh = await hub()
    const store = seed(hh, note('m-f'))
    expect(store.claim('m-f', 'main', Date.now())).toBe(true) // claimed for main long ago, before intent rows existed
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    // timing-ok: negative window: nothing is handed over
    await sleep(150)
    expect(after.got).toHaveLength(0)
    b.close()
  })

  test("(g) a replay of a routed message whose thread cannot answer: nothing goes to main, before or after a restart, and the row stays for the owner's choice", async () => {
    const hh = await hub()
    const n = note('m-g', 'text')
    ;(n.meta as Record<string, unknown>).trust = 'owner'
    // a row for the same id exists (routed before the restart), unclaimed with its deadline ahead; no workers.json: fallback
    const store = workerStoreOf(hh.bridge.ctx)
    const now = Date.now()
    store.addRoute({
      message_id: 'm-g',
      thread_id: 'trip',
      notification: n,
      woke_at: now,
      deadline_at: now + 600_000,
      cold: false,
    })
    const before = recorder()
    const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store })
    await a.route(n) // the relay replays the frame while its thread cannot answer: the frame is done, nothing goes to main
    a.close()
    expect(before.got).toHaveLength(0)
    expect(store.claimedBy('m-g')).toBeUndefined()
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    await b.route(n) // and once more after the restart
    // timing-ok: negative window: nothing is handed to main by itself, however often the frame comes
    await sleep(100)
    expect(after.got).toHaveLength(0)
    expect(store.unclaimed('trip').map((r) => r.message_id)).toEqual(['m-g']) // still waiting: the owner is asked, not main
    expect(store.pendingMainHandovers()).toHaveLength(0)
    b.close()
  })

  test('(h) a repeat after a restart takes the undo point only when the recorded one is of another folder', async () => {
    const hh = await hub()
    const store = seed(hh, { ...note('m-h', 'text'), meta: { ...note('m-h', 'text').meta, trust: 'owner' } as never })
    const points: Array<{ replace?: unknown }> = []
    const ctx = hh.bridge.ctx
    ctx.undo = {
      before: async (t: { replace?: unknown }) => void points.push(t),
      abandon() {},
      mainFolder: () => '/main',
      restoring: { waitFor: async () => {} },
      handOvers: { note() {} },
    } as never
    try {
      const before = held()
      const a = new ThreadRouter(ctx, before.emit, { store })
      a.resume()
      await waitFor(() => store.offer('m-h') !== undefined, 4000, 'parked')
      void a.offers.take(['m-h']).catch(() => {}) // the owner taps Have Main take it
      await waitFor(() => before.got.length === 1, 4000, 'the hand-over began')
      a.close()
      before.release(new BridgeStopping())
      expect(points.map((p) => p.replace)).toEqual([true]) // the original late fallback replaces the worker's point
      const after = recorder()
      const b = new ThreadRouter(ctx, after.emit, { store })
      b.resume()
      await waitFor(() => after.got.length === 1, 4000, 'main got it after the restart')
      expect(points.map((p) => p.replace)).toEqual([true, 'elsewhere'])
      b.close()
    } finally {
      ctx.undo = undefined
    }
  })

  test('(i) a repeat that keeps failing for its own reason is given up after 3 starts', async () => {
    const hh = await hub()
    const store = seed(hh, note('m-i'))
    const cut = held()
    const a = new ThreadRouter(hh.bridge.ctx, cut.emit, { store })
    a.resume()
    await waitFor(() => cut.got.length === 1, 4000, 'the hand-over began')
    a.close()
    cut.release(new BridgeStopping())
    let tries = 0
    const failing = async () => {
      tries++
      throw new Error('main is gone')
    }
    for (let start = 1; start <= 3; start++) {
      expect(store.pendingMainHandovers()).toHaveLength(1)
      const b = new ThreadRouter(hh.bridge.ctx, failing, { store })
      b.resume()
      await waitFor(() => tries === start, 4000, `start ${start} tried`)
      await sleep(30)
      b.close()
    }
    expect(store.pendingMainHandovers()).toHaveLength(0) // given up
    const after = recorder()
    const c = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    c.resume()
    // timing-ok: negative window: a repeat given up on is not handed over
    await sleep(150)
    expect(after.got).toHaveLength(0)
    expect(tries).toBe(3)
    c.close()
  })

  test('(j) a hand-over row whose route is unclaimed (close gave the claim back): main gets it once, through the deadline', async () => {
    const hh = await hub()
    const store = seed(hh, note('m-j'))
    store.beginMainHandover('m-j', Date.now()) // written, then close() gave the claim back: no claim stands
    expect(store.claimedBy('m-j')).toBeUndefined()
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    await waitFor(() => after.got.length >= 1, 4000, 'main got it')
    // timing-ok: negative window: main gets it exactly once
    await sleep(200)
    expect(after.got).toHaveLength(1)
    expect(store.pendingMainHandovers()).toHaveLength(0)
    b.close()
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

describe('BSUP-3: a message the relay sent twice is handled once', () => {
  test('(a) routed to the thread (armed, unclaimed), replayed, then the worker reads: the replay changes nothing, the worker has it, main does not', async () => {
    const hh = await hub()
    liveWorker(hh)
    const store = workerStoreOf(hh.bridge.ctx)
    const main = recorder()
    const r = new ThreadRouter(hh.bridge.ctx, main.emit, { store })
    const n = ownerNote('m-3a')
    await r.route(n)
    expect(main.got).toHaveLength(0) // the worker's to read
    await r.route(n) // the relay replays the frame: it used to hand the message to main here
    expect(main.got).toHaveLength(0)
    expect(store.claimedBy('m-3a')).toBeUndefined()
    const read = readInbound(hh.bridge.ctx, 'trip')
    expect(read.messages.map((m) => m.meta.message_id)).toEqual(['m-3a']) // the worker's to read, once
    expect(read.already_handled_by_main).not.toContain('m-3a')
    expect(store.claimedBy('m-3a')).toBe('worker:trip')
    r.close()
  })

  test('the worker reads same-millisecond routes in arrival order', async () => {
    const { bridge } = await hub()
    const ctx = bridge.ctx
    const store = workerStoreOf(ctx)
    const at = ctx.clock.now()
    // the later id sorts first: only the insertion order can put them right
    const ids = ['m_01K0000000000000000000000Z', 'm_01K0000000000000000000000A']
    for (const id of ids)
      store.addRoute({
        message_id: id,
        thread_id: 'trip',
        notification: ownerNote(id),
        woke_at: at,
        deadline_at: at + 60_000,
        cold: false,
      })
    expect(readInbound(ctx, 'trip').messages.map((n) => n.meta.message_id)).toEqual(ids)
  })

  test('(b) the worker already claimed it: the replay gives main nothing', async () => {
    const hh = await hub()
    liveWorker(hh)
    const store = workerStoreOf(hh.bridge.ctx)
    const main = recorder()
    const r = new ThreadRouter(hh.bridge.ctx, main.emit, { store })
    const n = ownerNote('m-3b')
    await r.route(n)
    expect(readInbound(hh.bridge.ctx, 'trip').messages).toHaveLength(1)
    await r.route(n)
    await sleep(50)
    expect(main.got).toHaveLength(0)
    expect(store.claimedBy('m-3b')).toBe('worker:trip')
    r.close()
  })

  test(
    '(c) main already took it (the owner tapped Have Main take it): the replay does not hand it over a second time',
    async () => {
      const hh = await hub()
      liveWorker(hh)
      const n = ownerNote('m-3c')
      const store = seed(hh, n) // past its deadline
      const main = recorder()
      const r = new ThreadRouter(hh.bridge.ctx, main.emit, { store })
      r.resume()
      await waitFor(() => store.offer('m-3c') !== undefined, 4000, 'parked at its deadline')
      expect(main.got).toHaveLength(0)
      await r.offers.take(['m-3c'])
      await waitFor(() => main.got.length === 1, 4000, 'the hand-over delivered')
      await waitFor(() => store.pendingMainHandovers().length === 0, 4000, 'recorded')
      await r.route(n)
      // timing-ok: negative window: the replay does not hand it over a second time
      await sleep(100)
      expect(main.got).toHaveLength(1)
      r.close()
    },
    t(45000),
  )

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

  test("(e) a crash (no close) during this path's emit: the restart's resume delivers once, a further replay nothing", async () => {
    const hh = await hub()
    liveWorker(hh)
    const store = workerStoreOf(hh.bridge.ctx)
    const n = ownerNote('m-3e')
    const before = held()
    const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store })
    await a.route(n)
    a.offers.park(store.route('m-3e') as never, 'deadline') // the deadline passes: parked for the owner
    const replay = a.offers.take(['m-3e']).catch(() => {}) // and the owner taps Have Main take it
    await waitFor(() => before.got.length === 1, 4000, 'the hand-over began') // the process dies here: a is never closed
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    await waitFor(() => after.got.length === 1, 4000, 'resume delivered it')
    await b.route(n)
    b.resume()
    // timing-ok: negative window: a further replay delivers nothing
    await sleep(100)
    expect(after.got).toHaveLength(1)
    expect(readInbound(hh.bridge.ctx, 'trip').messages).toHaveLength(0)
    before.release(new BridgeStopping())
    await replay
    b.close()
  })

  test('(f) the thread could not answer at the first route (parked, main never told), reachable at the restart: the replay leaves it for the worker, once', async () => {
    const hh = await hub() // no workers.json: the first route is parked
    const store = workerStoreOf(hh.bridge.ctx)
    const n = ownerNote('m-3f')
    const before = held()
    const a = new ThreadRouter(hh.bridge.ctx, before.emit, { store })
    await a.route(n)
    expect(before.got).toHaveLength(0) // it used to be handed to main here
    expect(store.offer('m-3f')).toBeDefined()
    a.close()
    expect(store.claimedBy('m-3f')).toBeUndefined() // main never got it: no claim stands
    liveWorker(hh) // the thread is reachable now
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    await b.route(n) // the relay replays: routed to the worker
    const read = readInbound(hh.bridge.ctx, 'trip')
    // timing-ok: negative window: the worker gets it and main does not
    await sleep(100)
    expect(read.messages).toHaveLength(1) // the worker gets it
    expect(after.got).toHaveLength(0) // and main does not
    b.close()
  })

  test("(g) a crash between onDeadline's claim and the hand-over: resume delivers once", async () => {
    const hh = await hub()
    const store = seed(hh, note('m-3g')) // past its deadline
    const ctx = hh.bridge.ctx as unknown as { undo: unknown }
    const real = ctx.undo
    ctx.undo = { restoring: { waitFor: () => new Promise(() => {}) }, mainFolder: () => 'main' } // the wait never ends
    const a = new ThreadRouter(hh.bridge.ctx, recorder().emit, { store })
    a.resume()
    await waitFor(() => store.claimedBy('m-3g') === 'main', 4000, 'main took the claim') // the process dies here
    ctx.undo = real
    const after = recorder()
    const b = new ThreadRouter(hh.bridge.ctx, after.emit, { store })
    b.resume()
    await waitFor(() => after.got.length === 1, 4000, 'resume delivered it')
    b.resume()
    // timing-ok: negative window: a second resume delivers nothing more
    await sleep(100)
    expect(after.got).toHaveLength(1)
    b.close()
  })

  test('(h) an older build claimed for main before its emit and stopped: the frame is not done, the replay reaches main once', async () => {
    const hh = await hub() // no workers.json: the message falls back
    const store = workerStoreOf(hh.bridge.ctx)
    const n = ownerNote('m-3h')
    store.claim('m-3h', 'main', Date.now()) // what every earlier build left: a main claim, no route row, no intent row
    const main = recorder()
    const r = new ThreadRouter(hh.bridge.ctx, main.emit, { store })
    await r.route(n)
    expect(main.got).toHaveLength(1)
    await sleep(50)
    expect(main.got).toHaveLength(1)
    r.close()
  })
})

test('reading an update resend emits a valid seen receipt for the owner message', async () => {
  const hh = await hub()
  const ctx = hh.bridge.ctx
  const { updateCopy } = await import('../src/router/update-resend.ts')
  const { parseFrame, newId } = await import('@talos-app/protocol')
  const id = newId('m')
  const copy = updateCopy(ownerNote(id))
  seed(hh, copy)
  const receipts: Array<{ id: string; valid: boolean }> = []
  const send = ctx.transport.sendEphemeral.bind(ctx.transport)
  ctx.transport.sendEphemeral = (frame) => {
    if (frame.type === 'receipt')
      receipts.push({
        id: frame.message_id,
        valid: parseFrame(frame, { direction: 'bridge_to_relay' }).ok,
      })
    return send(frame)
  }
  try {
    expect(readInbound(ctx, 'trip').messages.map((m) => m.meta.message_id)).toEqual([copy.meta.message_id])
    expect(receipts).toEqual([{ id, valid: true }])
  } finally {
    ctx.transport.sendEphemeral = send
  }
})

test('pruning after a backward clock correction does not redeliver a claimed message', async () => {
  const { bridge } = await hub()
  const { fakeClock } = await import('@talos-app/testkit')
  const clock = fakeClock('2026-11-12T12:00:00Z')
  const ctx = { ...bridge.ctx, clock }
  const store = workerStoreOf(ctx)
  const sentAt = clock.now()
  const id = 'm_01K0000000000000000000000B'
  store.addRoute({
    message_id: id,
    thread_id: 'trip',
    notification: ownerNote(id),
    woke_at: sentAt,
    deadline_at: sentAt + 60_000,
    cold: false,
  })
  clock.set(sentAt - 60_000)
  const read = () => readInbound(ctx, 'trip').messages.map((m) => m.meta.message_id)
  expect(read()).toEqual([id])
  expect(read()).toEqual([])
  clock.set(sentAt + 7 * 24 * 3600_000 - 30_000)
  store.prune(clock.now())
  expect(read()).toEqual([])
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

  test('a routed message the worker did not read is not given to main by a replay after disabling: it stays, and the owner chooses', async () => {
    const { ctx, main, router, disable, id } = await setup1061()
    const n = ownerNote(id)
    try {
      await router.route(n)
      disable()
      await router.route(n)
      expect(main.got).toEqual([])
      await router.route(n)
      expect(main.got).toEqual([])
      const store = workerStoreOf(ctx)
      expect(store.claimedBy(id)).toBeUndefined()
      expect(store.route(id)).toBeDefined() // kept for the owner's choice (the next look parks it and makes the card)
      router.offers.park(store.route(id) as never, 'switched_off') // the next look does this
      await router.offers.take([id]) // Have Main take it: once, however often it is replayed
      expect(main.got.map((m) => m.meta.message_id)).toEqual([id])
      await router.route(n)
      expect(main.got.map((m) => m.meta.message_id)).toEqual([id])
    } finally {
      router.close()
    }
  })

  test('a new message with no route row goes straight to main after disabling', async () => {
    const { main, router, disable, id } = await setup1061()
    try {
      disable()
      await router.route(ownerNote(id))
      expect(main.got.map((m) => m.meta.message_id)).toEqual([id])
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

  for (const looks of [0, 2])
    test(`an owner message Main was asked to take survives a stop mid hand-over (${looks} looks while Main has not answered)`, async () => {
      const id = 'm-recover'
      const { store, clock, ctx, heal } = await refusing(ownerNote(id))
      const blocked = held()
      const first = new ThreadRouter(ctx, blocked.emit, { store })
      first.resume()
      clock.advance(0)
      await waitFor(() => store.offer(id) !== undefined, 4000, 'parked')
      await first.offers.offersIdle()
      const taking = first.offers.take([id]).catch(() => {}) // the owner taps Have Main take it
      await waitFor(() => blocked.got.length === 1, 4000, 'the hand-over began')
      for (let i = 0; i < looks; i++) await first.offers.reconcile()
      expect(store.offer(id)).toBeDefined() // the only record of the take while its row is missing
      first.close()
      blocked.release(new BridgeStopping())
      await taking
      await first.offers.reconcile() // a last look of the stopping bridge
      heal()
      const after = recorder()
      const second = new ThreadRouter(ctx, after.emit, { store })
      try {
        second.resume()
        await run(clock, () => after.got.length > 0)
        expect(ids(after.got)).toEqual([id])
        expect(store.offer(id)).toBeUndefined()
        expect(store.hasMainHandover(id)).toBe(false)
      } finally {
        second.close()
      }
    })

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

  test('an overdue route is tried again by the same run once the database takes the row', async () => {
    const id = 'm-retry'
    const { store, clock, ctx, heal } = await refusing(note(id))
    const main = recorder()
    const r = new ThreadRouter(ctx, main.emit, { store })
    try {
      r.resume()
      for (let i = 0; i < 12; i++) {
        clock.advance(1_000)
        await turn()
      }
      expect(main.got).toHaveLength(0) // tried and refused, more than once
      heal()
      await run(clock, () => main.got.length > 0)
      expect(ids(main.got)).toEqual([id])
      expect(store.pendingMainHandovers()).toHaveLength(0)
    } finally {
      r.close()
    }
  })

  // a scheduled run with a route row, seen again: by a thread that cannot answer, and with dedicated sessions turned off
  for (const off of [false, true])
    test(`a replayed scheduled run is kept and tried again (dedicated sessions ${off ? 'off' : 'on'})`, async () => {
      const id = 'm-replay'
      const n = note(id, 'schedule_run')
      Object.assign(n.meta, { trust: 'owner', schedule_id: 's-1' })
      const { store, clock, ctx, heal } = await refusing(n)
      ctx.schedules = { sessionOnly: () => true } as never
      const main = recorder()
      const r = new ThreadRouter(ctx, main.emit, { store })
      const { DedicatedConfig } = await import('@talos-app/protocol')
      if (off) ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
      try {
        expect(r.decide(n).to).toBe(off ? 'main' : 'fallback')
        await r.route(n) // the frame is done: the unclaimed route row keeps the message
        expect(main.got).toHaveLength(0)
        expect(store.claimedBy(id)).toBeUndefined()
        heal()
        await run(clock, () => main.got.length > 0)
        expect(ids(main.got)).toEqual([id])
      } finally {
        r.close()
      }
    })

  test('a thread switched off: the look keeps the route and hands it over when the row can be written', async () => {
    const id = 'm-off'
    const { store, clock, ctx, heal } = await refusing(note(id))
    const main = recorder()
    const r = new ThreadRouter(ctx, main.emit, { store })
    const { DedicatedConfig } = await import('@talos-app/protocol')
    ctx.config.update((c) => ({ ...c, dedicated: DedicatedConfig.parse({ enabled: false }) }))
    try {
      r.tick(() => {})
      await turn()
      expect(main.got).toHaveLength(0)
      expect(store.claimedBy(id)).toBeUndefined()
      heal()
      r.tick(() => {})
      await run(clock, () => main.got.length > 0)
      expect(ids(main.got)).toEqual([id])
    } finally {
      r.close()
    }
  })
})
