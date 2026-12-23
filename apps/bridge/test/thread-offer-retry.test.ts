// A take that fails after the owner was told "Main is taking it" (issue 1758): a hand-over that throws for a reason of its own (here Main's
// emit) leaves the claim and the hand-over row, so Main would only get the message at the next start. The owner now gets one plain line,
// and the next looks repeat the hand-over through the router's own repeat (the one a start makes), so Main has the message once.
// Real hub and bridge over the FakeRelay on a fake clock. The words are written out on purpose.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CLAIM_DEADLINE_MS, type StatusWaitingT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { reportUnansweredFromEarlierRuns, SeenTracker } from '../src/context.ts'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { ThreadRouter as Router } from '../src/router/router.ts'
import { BridgeStopping } from '../src/stopping.ts'
import { eventually, type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const A1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4A1'
const SESSION_A = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const LINE = 'Talos could not hand the waiting message to Main. It will try again.'

let h: Harness | undefined
let clock: ReturnType<typeof fakeClock>
afterEach(async () => {
  if (h) h.bridge.ctx.closing = false
  await h?.stop()
  h = undefined
})

function workers() {
  writeFileSync(
    join((h as Harness).home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date(clock.now()).toISOString(),
        workers_supported: true,
        reads_control: true,
        subthreads_supported: true,
      },
      threads: {
        trip: {
          state: 'live',
          session_id: SESSION_A,
          tmux: 't-trip',
          pane_pid: 0,
          cwd: '/home/alex/trip',
          restarts: [],
          error: null,
        },
      },
    }),
  )
}

async function hub() {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    bridge: { pollMs: 2_000_000_000 },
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
          session_opts: { cwd: '/home/alex/trip' },
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join((h as Harness).home, 'run', 'hub.sock')))
  workers()
  return h
}

const router = () => (h as Harness).bridge.router as ThreadRouter
const store = () => router().store
const ctx = () => (h as Harness).bridge.ctx
const owner = (id: string): Notification => ({
  content: 'Book it',
  meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' } as never,
})
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0))
}
const pump = (check: () => void | Promise<void>, ms = 10_000) =>
  eventually(() => {
    clock.advance(50)
    return check()
  }, ms)
const idle = async () => {
  await router().offers.offersIdle()
  await settle()
}
const mainGot = (id: string) => (h as Harness).notes.filter((n) => n.meta.message_id === id)
const cards = (): CardT[] =>
  (h as Harness).relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'config')
    .map((f) => (f.frame as { card: CardT }).card)
    .filter((c) => typeof (c.payload as { thread_offer?: unknown } | undefined)?.thread_offer === 'object')
const systemRows = () =>
  ctx()
    .store.page({ thread_id: 'trip', limit: 50 })
    .messages.filter((m) => m.author === 'system')
    .map((m) => m.text ?? '')
const lines = () => systemRows().filter((s) => s.includes('could not hand'))

/** Main's emit: throws while `mode.fail` is set (or throws a stop), else records the message as the harness does. */
const mode: { fail: boolean; stop: boolean; calls: number; failId?: string; hold?: Promise<void> } = {
  fail: false,
  stop: false,
  calls: 0,
}
function emitting() {
  mode.fail = false
  mode.stop = false
  mode.calls = 0
  mode.failId = undefined
  mode.hold = undefined
  ;(h as Harness).bridge.setEmit(async (n) => {
    mode.calls++
    if (mode.stop) throw new BridgeStopping()
    if (mode.hold) await mode.hold
    if (mode.fail || n.meta.message_id === mode.failId) throw new Error('main did not answer')
    ;(h as Harness).notes.push(n)
  })
}

async function parked() {
  await router().route(owner(A1))
  await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000, () => workers())
  await idle()
  expect(mainGot(A1)).toHaveLength(0)
  await pump(() => expect(cards().length).toBeGreaterThan(0), 4_000)
  return cards()[cards().length - 1] as CardT
}

/** A look: the bridge's poll, then the offers' look to its end, then time moves on. */
async function tick(ms = 1_000) {
  ;(h as Harness).bridge.optionCTick()
  await idle()
  clock.advance(ms)
}

async function fromLine() {
  const w = router().offers.waitingLists().get('trip') as StatusWaitingT
  await (h as Harness).app.sendThreadSessionControl('trip', 'main_take', { ids_hash: w.ids_hash })
}

async function retriesDeliverOnce() {
  expect(mainGot(A1)).toHaveLength(0)
  expect(store().claimedBy(A1)).toBe('main')
  expect(store().hasMainHandover(A1)).toBe(true)
  mode.fail = false
  await tick(6_000) // past the first wait
  await tick()
  await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
  for (let i = 0; i < 4; i++) await tick(60_000)
  expect(mainGot(A1)).toHaveLength(1) // exactly once, however many looks
  expect(store().hasMainHandover(A1)).toBe(false)
  expect(store().offer(A1)).toBeUndefined()
  expect(lines()).toEqual([LINE]) // the one line of the failure; the success adds none
}

describe('1758 a take whose hand-over failed', () => {
  test('from the line: one plain line, then the next look delivers to Main once', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    await retriesDeliverOnce()
  })

  test('from the card: the same line once, the same repeat delivers once', async () => {
    await hub()
    const c = await parked()
    emitting()
    mode.fail = true
    await (h as Harness).app.resolveCard(c, 'primary', c.payload_hash)
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    await retriesDeliverOnce()
  })

  test('a hand-over that keeps failing: the line is said once, the repeats go on with a growing wait, and Main gets it once', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    await fromLine()
    await pump(() => expect(lines()).toHaveLength(1), 6_000)
    const at: number[] = []
    let calls = mode.calls
    for (let min = 0; min < 4 * 60; min++) {
      await tick(60_000)
      if (mode.calls > calls) at.push(clock.now())
      calls = mode.calls
    }
    const waits = at.slice(1).map((x, i) => x - (at[i] as number))
    expect(at.length).toBeGreaterThan(5) // far past three
    expect(at.length).toBeLessThan(15) // four hours: not a storm
    for (let i = 1; i < waits.length; i++)
      expect(waits[i] as number).toBeGreaterThanOrEqual((waits[i - 1] as number) - 60_000)
    expect(Math.max(...waits)).toBeLessThanOrEqual(31 * 60_000) // and never so long that a Main that came back waits for hours
    expect(store().hasMainHandover(A1)).toBe(true)
    expect(store().offer(A1)).toBeDefined()
    expect(lines()).toEqual([LINE])
    expect(systemRows().filter((s) => s.includes('could not be handed to the main session'))).toEqual([]) // told once already
    // Main was told of it once, however many tries: a stall resend must not send it many times over
    expect(
      ctx()
        .seen.unseenIds()
        .filter((id) => id === A1).length,
    ).toBeLessThanOrEqual(1)
    mode.fail = false
    await tick(31 * 60_000)
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
    for (let i = 0; i < 4; i++) await tick(31 * 60_000)
    expect(mainGot(A1)).toHaveLength(1)
    expect(store().hasMainHandover(A1)).toBe(false)
    expect(store().offer(A1)).toBeUndefined()
    expect(lines()).toEqual([LINE])
  })

  test('while another bridge owns the connection nothing is tried; once this one is back Main gets it once', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    const calls = mode.calls
    mode.fail = false
    ctx().superseded = true
    for (let i = 0; i < 4; i++) await tick(60_000)
    expect(mode.calls).toBe(calls)
    ctx().superseded = false
    for (let i = 0; i < 4; i++) await tick(60_000)
    expect(mainGot(A1)).toHaveLength(1)
  })
})

const ended = (cardId: string) =>
  [...(h as Harness).relay.frames]
    .reverse()
    .find(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.update' &&
        f.frame.card_id === cardId &&
        ['done', 'failed'].includes(f.frame.state),
    )?.frame as { state: string; result?: { ok: boolean; text: string } } | undefined

describe('1758 review: R1-5 the card does not claim a hand-over that failed', () => {
  test('the card ends as failed with plain words, not "Main is taking it"', async () => {
    await hub()
    const c = await parked()
    emitting()
    mode.fail = true
    await (h as Harness).app.resolveCard(c, 'primary', c.payload_hash)
    await pump(() => expect(ended(c.id)).toBeDefined(), 6_000)
    expect(ended(c.id)).toMatchObject({
      state: 'failed',
      result: { ok: false, text: 'Talos could not hand it to Main yet. It will try again.' },
    })
  })
})

/** The bridge stops (the old router closes) and starts again: a new router on the same store, its own emit recorded. */
function restart() {
  router().close()
  const got: Notification[] = []
  const b = new Router(ctx(), async (n) => void got.push(n), { store: store() })
  b.resume()
  return { got, b }
}

describe('1760 a take whose hand-over row was never written, then a restart', () => {
  test('the row insert throws and Main throws: after the restart Main gets it once, with no second line', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    const st = store()
    const real = st.beginMainHandover.bind(st)
    let calls = 0
    st.beginMainHandover = (id: string, now: number) => {
      if (calls++ === 0) throw new Error('disk is busy')
      real(id, now)
    }
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    expect(st.claimedBy(A1)).toBe('main')
    expect(st.hasMainHandover(A1)).toBe(false)
    expect(st.offer(A1)).toBeDefined()
    const { got, b } = restart() // before the next look: the in-memory retry list is gone
    await pump(() => expect(got.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 6_000)
    for (let i = 0; i < 4; i++) await tick(60_000)
    expect(got.filter((n) => n.meta.message_id === A1)).toHaveLength(1) // once, however many looks
    expect(mainGot(A1)).toHaveLength(0)
    expect(st.hasMainHandover(A1)).toBe(false)
    expect(st.offer(A1)).toBeUndefined()
    expect(lines()).toEqual([LINE]) // no new failure line
    expect(systemRows().filter((s) => s.includes('as you asked'))).toHaveLength(1)
    b.close()
  })

  test('a worker has it: the start hands nothing over and the offer is dropped', async () => {
    await hub()
    await parked()
    emitting()
    const st = store()
    st.stampTaken([A1], clock.now())
    expect(st.claim(A1, 'worker:trip', clock.now())).toBe(true)
    const { got, b } = restart()
    for (let i = 0; i < 3; i++) await tick(60_000)
    expect(got).toHaveLength(0)
    expect(st.offer(A1)).toBeUndefined()
    b.close()
  })
})

/** A look of the restarted router's own offers, then time moves on (the harness poll still belongs to the closed one). */
async function look(b: Router, ms = 1_000) {
  await b.offers.reconcile()
  await settle()
  clock.advance(ms)
}

/** The row insert throws for these ids (each for its first `times` calls), as a busy database would. */
function failInsert(ids: string[], times: number) {
  const st = store()
  const real = st.beginMainHandover.bind(st)
  const seen = new Map<string, number>()
  st.beginMainHandover = (id: string, now: number) => {
    const n = seen.get(id) ?? 0
    seen.set(id, n + 1)
    if (ids.includes(id) && n < times) throw new Error('disk is busy')
    real(id, now)
  }
}

describe('1760 review: the recovery itself meets faults', () => {
  test('(b) Main fails at the first look after the restart: a later look in the same run delivers it once', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    failInsert([A1], 1)
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    router().close()
    const got: Notification[] = []
    let calls = 0
    const b = new Router(
      ctx(),
      async (n) => {
        if (calls++ === 0) throw new Error('main did not answer')
        got.push(n)
      },
      { store: store() },
    )
    b.resume()
    for (let i = 0; i < 8; i++) await look(b, 40_000)
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(got.filter((n) => n.meta.message_id === A1)).toHaveLength(1)
    expect(store().offer(A1)).toBeUndefined()
    b.close()
  })
})

const failTake = async () => {
  emitting()
  mode.fail = true
  await fromLine()
  await pump(() => expect(lines()).toHaveLength(1), 6_000)
}

describe('723 review: Main is never taken as stuck on a message it has not got', () => {
  test('after a restart the owner is not told to send again a message that is still being handed over', async () => {
    await hub()
    await parked()
    await failTake()
    // the entry of the run before: this one has a new run id
    const seen = new SeenTracker({ store: ctx().store, clock })
    seen.undelivered = ctx().seen.undelivered
    const old = ctx().seen
    ctx().seen = seen
    await reportUnansweredFromEarlierRuns(ctx())
    expect(systemRows().filter((s) => s.includes('may not have been answered'))).toEqual([])
    ctx().seen = old
  })
})
