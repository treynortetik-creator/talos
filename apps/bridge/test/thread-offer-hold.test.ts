// A message for a thread whose session is restarting, or whose screen is flagged as one Talos does not type into, waits up to 60 s from its
// arrival before it is parked and offered (router/hold.ts). Real hub and bridge over the FakeRelay on a fake clock; workers.json is written by
// the test as the supervisor would. No real claude. The words are written out here on purpose.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, NEEDS_YOU_UNTYPEABLE } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { readInbound } from '../src/tools/read-inbound.ts'
import { readWake } from '../src/worker/files.ts'
import { configCards, eventually, type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const [A1, B1, C1] = ['A1', 'B1', 'C1'].map((s) => `m_01JBF3V7Q8K2M4N6P8R0S2T4${s}`) as [string, string, string]
const SESSION_A = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

let h: Harness | undefined
let clock: ReturnType<typeof fakeClock>
// what the test wrote for the thread's session; `workers()` writes it again at the clock's time (a fresh heartbeat)
let cur: { state: string; over: Record<string, unknown> } = { state: 'live', over: {} }
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id === 'trip' ? 'Trip' : id,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

function workers(state = cur.state, over: Record<string, unknown> = cur.over) {
  cur = { state, over }
  const home = (h as Harness).home
  const entry: Record<string, unknown> = {
    state,
    session_id: SESSION_A,
    tmux: 't-trip',
    pane_pid: 0,
    cwd: '/home/alex/trip',
    restarts: [],
    error: state === 'failed' ? { code: 'crash_loop', message: 'it keeps stopping' } : null,
    ...over,
  }
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(clock.now()).toISOString(),
        workers_supported: true,
        reads_control: true,
        subthreads_supported: true,
      },
      threads: { trip: entry },
    }),
  )
}

/** A hub with a dedicated thread `trip` and a sub-thread `packing` under it (led by trip). `quiet`: no poll of its own (a test that plays a restart ticks by hand). */
async function hub(o: { quiet?: boolean } = {}) {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    ...(o.quiet ? { bridge: { pollMs: 2_000_000_000 } } : {}),
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', { session: 'dedicated', session_opts: { cwd: '/home/alex/trip' } }),
        thread('packing', { parent_id: 'trip' }),
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  workers('live', {})
  return h
}

const router = () => (h as Harness).bridge.router as ThreadRouter
const store = () => router().store
const ctx = () => (h as Harness).bridge.ctx

const owner = (id: string, text = 'Book it', extra: Record<string, unknown> = {}): Notification => ({
  content: text,
  meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner', ...extra } as never,
})

/** Lets what is in flight finish: a few turns of the real event loop (the bridge's clock is fake, its I/O is not). */
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0))
}

/** The router's own look at its offers, when it has one (the unchanged code has none, and the test then fails on what it asserts). */
/** `eventually`, moving the fake clock a little at each look: the inbound queue's settle window runs on the bridge's clock. */
const pump = (check: () => void | Promise<void>, ms = 10_000) =>
  eventually(() => {
    clock.advance(50)
    return check()
  }, ms)

const idle = async () => {
  await (router() as unknown as { offersIdle?: () => Promise<void> }).offersIdle?.()
  await settle()
}

type OfferPayload = { thread: string; reason: string; ids: string[]; primary: string; other: string }
const offerOf = (c: CardT) => (c.payload as { thread_offer: OfferPayload }).thread_offer
const cards = (): CardT[] =>
  configCards<CardT>(h as Harness).filter(
    (c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object',
  )
const mainGot = (id: string) => (h as Harness).notes.filter((n) => n.meta.message_id === id)
const offerRows = (): Array<Record<string, unknown>> => {
  try {
    return ctx().store.db.query('SELECT * FROM route_offers ORDER BY offered_at, rowid').all() as never
  } catch {
    return []
  }
}
/** A session that failed, as the supervisor writes it. */
const failedBecause = () => ({
  error: { code: 'folder_claimed', detail: 'busy', at: new Date(clock.now()).toISOString() },
})
const SCREEN = { kind: NEEDS_YOU_UNTYPEABLE, since: '2031-01-01T00:00:00.000Z' }
const restarting = { stopped_why: 'restart' }
/** The 60 s hold, in the fake clock's own steps (the heartbeat renewed at each). */
const later = (ms: number) => pastClaimDeadline(clock, ms, () => workers())
const heldIds = () =>
  store()
    .unclaimed('trip')
    .map((r) => r.message_id)

describe('an owner message for a restarting session or a flagged screen waits 60 s before a card', () => {
  for (const [name, state, over] of [
    ['a restart stop', 'stopping', restarting],
    ['a flagged screen', 'live', { needs_you: SCREEN }],
  ] as const) {
    test(`${name}: no card at once; the message is stored, unclaimed, named in the wake, and not given to Main`, async () => {
      await hub()
      workers(state, over)
      await router().route(owner(A1))
      await idle()
      expect(cards()).toHaveLength(0)
      expect(offerRows()).toHaveLength(0)
      expect(heldIds()).toEqual([A1])
      expect(store().claimedBy(A1)).toBeUndefined()
      expect(readWake((h as Harness).home, 'trip')?.message_ids).toEqual([A1])
      expect(mainGot(A1)).toHaveLength(0)
    })

    test(`${name}: the session takes it inside the 60 s: it goes to the session as usual, no card, ever`, async () => {
      await hub()
      workers(state, over)
      await router().route(owner(A1))
      await later(20_000)
      workers('live', {}) // back, and typing works
      expect(readInbound(ctx(), 'trip').messages.map((m) => m.meta.message_id)).toEqual([A1])
      await later(120_000)
      await idle()
      expect(cards()).toHaveLength(0)
      expect(store().claimedBy(A1)).toBe('worker:trip')
      expect(mainGot(A1)).toHaveLength(0)
    })

    test(`${name}: back inside the 60 s but not yet reading it at 60 s: it keeps its usual deadline, no card`, async () => {
      await hub()
      workers(state, over)
      await router().route(owner(A1))
      await later(20_000)
      workers('live', {})
      await later(60_000)
      await idle()
      expect(cards()).toHaveLength(0)
      expect(heldIds()).toEqual([A1])
    })

    test(`${name}: an attachment that cannot be given to the thread is not held: one card at once, for that reason`, async () => {
      await hub()
      workers(state, over)
      const media = join((h as Harness).home, 'media')
      mkdirSync(media, { recursive: true })
      await router().route(owner(A1, 'See the photo', { kind: 'file', file_path: join(media, 'md_gone.png') }))
      await pump(() => expect(cards()).toHaveLength(1), 4_000)
      expect((cards()[0] as CardT).title).toContain("your attachment couldn't be given to it")
      expect((cards()[0] as CardT).kill_label).toBe('Drop it')
      expect(mainGot(A1)).toHaveLength(0)
    })

    test(`${name}: still not reachable after 60 s: parked and offered once, with the new first sentence and the same reason`, async () => {
      await hub()
      workers(state, over)
      await router().route(owner(A1))
      await later(50_000)
      await idle()
      expect(cards()).toHaveLength(0) // not sooner than 60 s
      await later(20_000)
      const c = await pump(() => expect(cards()).toHaveLength(1), 4_000).then(() => cards()[0] as CardT)
      expect(c.title).toStartWith("Your message hasn't reached Trip yet. It stays queued")
      expect(c.title.length).toBeLessThanOrEqual(120)
      expect(c.title).toContain(name === 'a restart stop' ? "its session isn't running" : "it couldn't take messages")
      expect(c.primary_label).toBe('Have Main take it')
      expect(c.kill_label).toBe('Keep waiting')
      expect(mainGot(A1)).toHaveLength(0)
      expect(offerRows()).toHaveLength(1)
    })

    test(`${name}: three messages in the 60 s make ONE card that lists all three`, async () => {
      await hub()
      workers(state, over)
      await router().route(owner(A1, 'one'))
      await later(5_000)
      await router().route(owner(B1, 'two'))
      await later(5_000)
      await router().route(owner(C1, 'three'))
      await later(80_000)
      await idle()
      expect(cards()).toHaveLength(1)
      expect(offerOf(cards()[0] as CardT).ids).toEqual([A1, B1, C1])
    })

    test(`${name}: the same message sent again (a replayed frame) is held once, one row`, async () => {
      await hub()
      workers(state, over)
      await router().route(owner(A1))
      await router().route(owner(A1))
      expect(heldIds()).toEqual([A1])
    })
  }

  test('a held message is still read before a later one, also when its 60 s end first', async () => {
    await hub()
    workers('stopping', restarting)
    await router().route(owner(A1, 'do it'))
    await later(5_000)
    await router().route(owner(B1, 'only the first part'))
    await later(15_000)
    workers('live', {}) // back, but busy with something else: it reads nothing yet
    await later(10_000)
    await router().route(owner(C1, 'no, stop'))
    await later(60_000)
    await idle()
    expect(cards()).toHaveLength(0)
    expect(readInbound(ctx(), 'trip').messages.map((m) => m.meta.message_id)).toEqual([A1, B1, C1])
  })

  test('a held message whose 60 s ended with the session back gets the whole claim deadline from then, and then a card', async () => {
    await hub()
    workers('stopping', restarting)
    await router().route(owner(A1))
    await later(20_000)
    workers('live', {})
    await later(60_000)
    await later(9 * 60_000)
    await idle()
    expect(cards()).toHaveLength(0)
    await later(2 * 60_000)
    await pump(() => expect(cards()).toHaveLength(1), 4_000)
  })

  test('messages 30 s apart are not one group: the later one keeps its own 60 s', async () => {
    await hub()
    workers('stopping', restarting)
    await router().route(owner(A1))
    await later(30_000)
    await router().route(owner(B1))
    await later(35_000)
    await pump(() => expect(cards()).toHaveLength(1), 2_000)
    expect(offerOf(cards()[0] as CardT).ids).toEqual([A1])
  })

  test('only the owner is held for: the same text from another agent is not', async () => {
    await hub()
    workers('stopping', restarting)
    await router().route(owner(A1, 'hello', { trust: 'agent' }))
    await idle()
    const row = store().route(A1)
    expect(row && row.deadline_at - row.woke_at).not.toBe(60_000)
    expect(mainGot(A1)).toHaveLength(1)
  })

  test("an older version's leftover (Main's claim, no route) still reaches Main when it is replayed during a restart", async () => {
    await hub()
    workers('stopping', restarting)
    store().claim(A1, 'main', clock.now())
    await router().route(owner(A1))
    await idle()
    expect(mainGot(A1)).toHaveLength(1)
  })

  test('a bridge restart inside the 60 s loses nothing: the row and its deadline are kept, and the card still comes at 60 s', async () => {
    await hub({ quiet: true })
    workers('stopping', restarting)
    await router().route(owner(A1))
    const row = store().route(A1)
    expect((row?.deadline_at ?? 0) - (row?.woke_at ?? 0)).toBe(60_000)
    router().close()
    clock.advance(30_000)
    workers()
    const { ThreadRouter: Router } = await import('../src/router/router.ts')
    const b = new Router(ctx(), async () => {}, { store: store() })
    b.resume()
    expect(cards()).toHaveLength(0)
    await later(40_000)
    await pump(() => expect(cards()).toHaveLength(1), 4_000)
    b.close()
  })

  test('a session that fails for good while the message is held: the card comes at once, as today', async () => {
    await hub()
    workers('stopping', restarting)
    await router().route(owner(A1))
    workers('failed', failedBecause())
    ctx().config.refresh()
    ;(h as Harness).bridge.optionCTick()
    await pump(() => expect(cards()).toHaveLength(1), 4_000)
    expect(`${cards()[0]?.title} ${cards()[0]?.body}`).toContain('another session is working in its folder')
  })

  test('every other stop reason is unchanged: parked and offered at once', async () => {
    for (const why of ['owner', 'governor', 'cap', 'idle']) {
      await hub()
      workers('stopping', { stopped_why: why })
      await router().route(owner(A1))
      await pump(() => expect(cards()).toHaveLength(1), 4_000)
      await h?.stop()
      h = undefined
    }
  })

  test('what is not an owner message is unchanged: a wake for Main from a restarting session goes to Main at once', async () => {
    await hub()
    workers('stopping', restarting)
    await router().route({
      content: 'run it',
      meta: { message_id: B1, thread_id: 'trip', kind: 'wake', trust: 'agent', wake_for: 'main' } as never,
    })
    await idle()
    expect(store().route(B1)).toBeUndefined()
    expect(heldIds()).toEqual([])
  })
})
