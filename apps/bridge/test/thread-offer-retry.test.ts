// A take that fails after the owner was told "Main is taking it" (issue 1758): a hand-over that throws for a reason of its own (here Main's
// emit) leaves the claim and the hand-over row, so Main would only get the message at the next start. The owner now gets one plain line,
// and the next looks repeat the hand-over through the router's own repeat (the one a start makes), so Main has the message once.
// Real hub and bridge over the FakeRelay on a fake clock. The words are written out on purpose.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CLAIM_DEADLINE_MS, type StatusWaitingT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { ThreadRouter as Router } from '../src/router/router.ts'
import { BridgeStopping } from '../src/stopping.ts'
import { eventually, type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const A1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4A1'
const B1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4B1'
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

  test('a hand-over that keeps failing: the line is said once, never once per look, and the repeats are bounded', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    await fromLine()
    await pump(() => expect(lines()).toHaveLength(1), 6_000)
    const afterTake = mode.calls
    for (let i = 0; i < 12; i++) await tick(120_000)
    expect(lines()).toHaveLength(1)
    expect(mode.calls - afterTake).toBeLessThanOrEqual(3) // the router gives it up after three failed repeats
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().hasMainHandover(A1)).toBe(false) // given up: its own plain line says so (router.redeliver)
    expect(systemRows().filter((s) => s.includes('could not be handed to the main session'))).toHaveLength(1)
  })

  test('a stop in the middle of the take is unchanged: no line, no repeat by the look, the next start finishes it', async () => {
    await hub()
    await parked()
    emitting()
    mode.stop = true
    await fromLine()
    await pump(() => expect(mode.calls).toBe(1), 6_000)
    await idle()
    for (let i = 0; i < 3; i++) await tick(60_000)
    expect(lines()).toHaveLength(0)
    expect(mode.calls).toBe(1) // the look did not repeat it: only a start does
    expect(mainGot(A1)).toHaveLength(0)
    expect(store().hasMainHandover(A1)).toBe(true)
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

/** A second parked message of the thread (the first one's card is replaced by one for both). */
async function parkedSecond() {
  await router().route(owner(B1))
  await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000, () => workers())
  await idle()
  await pump(() => expect(cards().length).toBeGreaterThan(1), 4_000)
}

describe('1758 review: R1-1 the hand-over row was never written', () => {
  test('the row insert throws and Main throws too: the line is said, the row is written again, and Main gets it once', async () => {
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
    expect(st.hasMainHandover(A1)).toBe(false)
    mode.fail = false
    await tick(6_000)
    await tick()
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
    for (let i = 0; i < 3; i++) await tick(60_000)
    expect(mainGot(A1)).toHaveLength(1)
    expect(lines()).toEqual([LINE])
  })
})

describe('1758 review: R1-2 a repeat that is still running is not an attempt', () => {
  test('many looks while one repeat hangs, then it fails: the looks still go on and deliver', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    let reject: (e: Error) => void = () => {}
    mode.hold = new Promise<void>((_, rej) => {
      reject = rej
    })
    mode.fail = false
    await tick(6_000)
    await tick()
    await pump(() => expect(mode.calls).toBeGreaterThanOrEqual(2), 4_000) // the repeat is in Main's emit, held
    for (let i = 0; i < 8; i++) await tick(120_000) // looks while it is held
    reject(new Error('main went away'))
    mode.hold = undefined
    await settle()
    for (let i = 0; i < 3; i++) await tick(120_000)
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
    expect(lines()).toEqual([LINE])
  })
})

describe('1758 review: R1-3 one "as you asked" per take', () => {
  test('the first message goes, the second fails and is repeated: the notice is not said again', async () => {
    await hub()
    await parked()
    await parkedSecond()
    emitting()
    mode.failId = B1
    await fromLine()
    await pump(() => expect(lines()).toHaveLength(1), 6_000)
    mode.failId = undefined
    await tick(6_000)
    await tick()
    await pump(() => expect(mainGot(B1)).toHaveLength(1), 4_000)
    for (let i = 0; i < 2; i++) await tick(60_000)
    expect(systemRows().filter((s) => s.includes('as you asked'))).toHaveLength(1)
  })
})

describe('1758 review: R1-4 a skipped row does not use up the notice', () => {
  test('a hand-off row before a message of the same take: the message still gets "as you asked"', async () => {
    await hub()
    await parked()
    await parkedSecond()
    emitting()
    const st = store()
    st.stampTaken([A1, B1], clock.now())
    for (const id of [A1, B1]) {
      expect(st.claim(id, 'main', clock.now())).toBe(true)
      st.beginMainHandover(id, clock.now())
    }
    const a = st.route(A1) as NonNullable<ReturnType<typeof st.route>>
    const handoff = { ...a, notification: { ...a.notification, meta: { ...a.notification.meta, kind: 'handoff' } } }
    const seen = new Set<number>()
    router().redeliver(handoff as never, seen as never)
    router().redeliver(st.route(B1) as never, seen as never)
    await pump(() => expect(mainGot(B1)).toHaveLength(1), 4_000)
    await pump(() => expect(systemRows().filter((s) => s.includes('as you asked'))).toHaveLength(1), 4_000)
  })
})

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

describe('1758 review: the point before the hand-over throws', () => {
  test('the line is said once and the repeat delivers to Main once', async () => {
    await hub()
    await parked()
    emitting()
    const undo = ctx().undo as NonNullable<ReturnType<typeof ctx>['undo']>
    const real = undo.before.bind(undo)
    let calls = 0
    undo.before = async (...a: Parameters<typeof real>) => {
      if (calls++ === 0) throw new Error('no space for a point')
      return real(...a)
    }
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    expect(mainGot(A1)).toHaveLength(0)
    await tick(6_000)
    await tick()
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 4_000)
    for (let i = 0; i < 3; i++) await tick(60_000)
    expect(mainGot(A1)).toHaveLength(1)
    expect(lines()).toEqual([LINE])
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

  test('a row that was written is repeated by the start only: once, as before', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    expect(store().hasMainHandover(A1)).toBe(true)
    const { got, b } = restart()
    await pump(() => expect(got.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 6_000)
    for (let i = 0; i < 3; i++) await tick(60_000)
    expect(got.filter((n) => n.meta.message_id === A1)).toHaveLength(1)
    expect(store().offer(A1)).toBeUndefined()
    expect(lines()).toEqual([LINE])
    b.close()
  })

  test('Main already got it (the offer row is gone): the start hands nothing over', async () => {
    await hub()
    await parked()
    emitting()
    await fromLine()
    await pump(() => expect(mainGot(A1)).toHaveLength(1), 6_000)
    expect(store().offer(A1)).toBeUndefined()
    const { got, b } = restart()
    for (let i = 0; i < 3; i++) await tick(60_000)
    expect(got).toHaveLength(0)
    expect(mainGot(A1)).toHaveLength(1)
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
  test('(a) its own row insert throws once after the restart: the offer is kept and Main still gets it once', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    failInsert([A1], 2) // the take's insert, then the recovery's
    await fromLine()
    await pump(() => expect(lines()).toEqual([LINE]), 6_000)
    const { got, b } = restart()
    for (let i = 0; i < 8; i++) await look(b, 6_000)
    expect(got.filter((n) => n.meta.message_id === A1)).toHaveLength(1)
    expect(store().offer(A1)).toBeUndefined()
    expect(store().hasMainHandover(A1)).toBe(false)
    expect(lines()).toEqual([LINE])
    b.close()
  })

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

  test('(c) a take of two where one row was written and one insert failed: one "as you asked" after the restart', async () => {
    await hub()
    await parked()
    await parkedSecond()
    emitting()
    mode.fail = true
    failInsert([B1], 1)
    await fromLine()
    await pump(() => expect(lines()).toHaveLength(1), 6_000)
    expect(store().hasMainHandover(A1)).toBe(true)
    expect(store().hasMainHandover(B1)).toBe(false)
    const { got, b } = restart()
    for (let i = 0; i < 6; i++) await look(b, 40_000)
    expect(got.map((n) => n.meta.message_id).sort()).toEqual([A1, B1])
    expect(systemRows().filter((s) => s.includes('as you asked'))).toHaveLength(1)
    b.close()
  })
})

describe('1771 follow-ups of 1760', () => {
  test('(1) a resume repeat that fails does not use up "as you asked": the next message that gets there says it', async () => {
    await hub()
    await parked()
    await parkedSecond()
    emitting()
    mode.fail = true
    failInsert([B1], 1) // A1's row is written, B1's insert throws
    await fromLine()
    await pump(() => expect(lines()).toHaveLength(1), 6_000)
    expect(store().hasMainHandover(A1)).toBe(true)
    expect(store().hasMainHandover(B1)).toBe(false)
    router().close()
    // the new run: Main refuses A1 and accepts B1
    const got: Notification[] = []
    const b = new Router(
      ctx(),
      async (n) => {
        if (n.meta.message_id === A1) throw new Error('main did not answer')
        got.push(n)
      },
      { store: store() },
    )
    b.resume()
    for (let i = 0; i < 6; i++) await look(b, 40_000)
    expect(got.map((n) => n.meta.message_id)).toEqual([B1])
    expect(systemRows().filter((s) => s.includes('as you asked'))).toHaveLength(1)
    b.close()
  })

  test('(2) a row insert that keeps failing is counted as a try: the give-up line comes after the cap', async () => {
    await hub()
    await parked()
    emitting()
    mode.fail = true
    const st = store()
    const original = st.beginMainHandover
    st.beginMainHandover = () => {
      throw new Error('disk is busy')
    }
    await fromLine()
    await pump(() => expect(lines()).toHaveLength(1), 6_000)
    let calls = 0
    const real = st.beginMainHandover
    st.beginMainHandover = (...a: Parameters<typeof real>) => {
      calls++
      return real(...a)
    }
    for (let i = 0; i < 30; i++) await tick(600_000)
    const before = calls
    for (let i = 0; i < 10; i++) await tick(600_000)
    expect(calls).toBe(before) // given up: no more inserts
    expect(calls).toBeLessThanOrEqual(5)
    expect(systemRows().some((s) => s.includes('stopped trying'))).toBe(true)
    // the line says it is kept: the disk heals, more looks run, and the next start still hands it to Main
    st.beginMainHandover = original
    for (let i = 0; i < 3; i++) await tick(600_000)
    expect(store().offer(A1)).toBeTruthy()
    router().close()
    const got: Notification[] = []
    const b = new Router(ctx(), async (n) => void got.push(n), { store: store() })
    b.resume()
    for (let i = 0; i < 6; i++) await look(b, 40_000)
    expect(got.map((n) => n.meta.message_id)).toEqual([A1])
    b.close()
  })
})
