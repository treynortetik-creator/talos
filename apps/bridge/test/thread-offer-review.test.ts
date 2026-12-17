// Findings of the review of the park-and-offer change (no automatic hand-over to Main, 12-15), each with the case that went wrong:
// a stop in the middle of a take, a card that ran out for a message that can never be waited for, a take slower than the app's wait,
// Keep waiting / Drop it on a message Main is already taking, and the notices of a take a stop cut short. Real hub and bridge over the
// FakeRelay on a fake clock; workers.json is written by the test as the supervisor would. No real claude. The words are written out here on
// purpose: a test that imported them would pass when a sentence was changed by mistake.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CLAIM_DEADLINE_MS, type StatusWaitingT } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import { ThreadRouter } from '../src/router/router.ts'
import { eventually, type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const HOUR = 3_600_000
const [A1, B1] = ['A1', 'B1'].map((s) => `m_01JBF3V7Q8K2M4N6P8R0S2T4${s}`) as [string, string]
const SESSION_A = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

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

async function hub(o: { quiet?: boolean } = {}) {
  clock = fakeClock(new Date().toISOString())
  h = await startHarness({
    clock,
    ...(o.quiet ? { bridge: { pollMs: 2_000_000_000 } } : {}),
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
const owner = (id: string, text = 'Book it'): Notification => ({
  content: text,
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
const ended = (cardId: string) =>
  [...(h as Harness).relay.frames]
    .reverse()
    .find(
      (f) =>
        f.direction === 'from_bridge' &&
        f.frame.type === 'card.update' &&
        f.frame.card_id === cardId &&
        ['done', 'failed'].includes(f.frame.state),
    )?.frame as { state: string; result?: { ok: boolean; text: string; ran?: boolean } } | undefined
const offerRows = (): Array<Record<string, unknown>> =>
  ctx().store.db.query('SELECT * FROM route_offers ORDER BY offered_at, rowid').all() as never
const systemRows = () =>
  ctx()
    .store.page({ thread_id: 'trip', limit: 50 })
    .messages.filter((m) => m.author === 'system')
    .map((m) => m.text ?? '')
const tap = (c: CardT, action: 'primary' | 'kill' = 'primary') =>
  (h as Harness).app.resolveCard(c, action, c.payload_hash)
const oneCard = async () => {
  await pump(() => expect(cards().length).toBeGreaterThan(0), 4_000)
  return cards()[cards().length - 1] as CardT
}
const pastDeadline = () => pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000, () => workers())

async function parked(id = A1, text = 'Book it') {
  await router().route(owner(id, text))
  await pastDeadline()
  await idle()
  expect(mainGot(id)).toHaveLength(0)
  return oneCard()
}

/** The owner's decision as inbound-cards leaves it in the ledger when the handler has not run (a stop right after the tap). */
function decide(c: CardT, action: 'primary' | 'kill') {
  const moved = ctx().ledger.resolve(
    { card_id: c.id, action, payload_hash: c.payload_hash, ts: new Date(clock.now()).toISOString() } as never,
    clock.now(),
  )
  expect(moved.ok).toBe(true)
}

/** The thread is switched off: its parked message can never be waited for. */
const switchOff = () =>
  ctx().config.update((cf) => ({
    ...cf,
    threads: cf.threads.map((x) => (x.id === 'trip' ? { ...x, session: 'shared' as const } : x)),
  }))

describe('R1-1 a stop in the middle of a take', () => {
  test('the card does not say "It is no longer waiting"; after the restart Main gets it once and the card says so', async () => {
    await hub({ quiet: true })
    const c = await parked()
    router().close()
    decide(c, 'primary')
    ctx().closing = true // the bridge began to stop: the claim for Main is refused
    await ctx()
      .threadOffers?.onResolved(ctx().ledger.get(c.id) as never, 'primary', 'card.resolve')
      .catch(() => {})
    await settle()
    expect(ended(c.id)).toBeUndefined() // nothing was said: it is not over
    expect(store().claimedBy(A1)).toBeUndefined()
    expect(offerRows()[0]?.taken_at).not.toBeNull() // the owner's choice is kept
    ctx().closing = false
    const after: Notification[] = []
    const b = new ThreadRouter(ctx(), async (n) => void after.push(n), { store: store() })
    b.resume()
    await pump(() => expect(after.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 4_000)
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Main is taking it.'), 4_000)
    expect(ended(c.id)?.result?.ran).toBeUndefined()
    b.close()
  })
})

describe('R1-2 a card that ran out', () => {
  test('for a message that can never be waited for (switched off) a new card is made; for one that can wait it is a Keep waiting', async () => {
    await hub()
    await router().route(owner(A1))
    switchOff()
    ;(h as Harness).bridge.optionCTick()
    const first = await oneCard()
    expect(first.kill_label).toBe('Drop it')
    clock.jump(24 * HOUR + 1_000)
    workers()
    ;(h as Harness).bridge.optionCTick()
    await pump(() => expect(cards()).toHaveLength(2), 6_000)
    const second = cards()[1] as CardT
    expect(second.id).not.toBe(first.id)
    expect((second.payload as { thread_offer: { ids: string[] } }).thread_offer.ids).toEqual([A1])
    expect(second.kill_label).toBe('Drop it')
    expect(mainGot(A1)).toHaveLength(0)
  })

  test('a message that can wait: its card running out is still a Keep waiting, with no new card', async () => {
    await hub()
    await parked()
    clock.jump(24 * HOUR + 1_000)
    workers()
    ;(h as Harness).bridge.optionCTick()
    await pump(() => expect(store().offer(A1)?.kept_at).not.toBeNull(), 6_000)
    ;(h as Harness).bridge.optionCTick()
    await idle()
    expect(cards()).toHaveLength(1)
  })
})

describe('R1-3 the take from the line is accepted at once', () => {
  test('a hand-over slower than the app waits still gets its result at once; a replay gets the same stored result', async () => {
    await hub()
    await parked()
    let release: () => void = () => {}
    const gate = new Promise<void>((res) => {
      release = res
    })
    ;(h as Harness).bridge.setEmit(async (n) => {
      ;(h as Harness).notes.push(n)
      await gate // Main is slow
    })
    const w = router().offers.waitingLists().get('trip') as StatusWaitingT
    const f = await (h as Harness).app.sendThreadSessionControl('trip', 'main_take', { ids_hash: w.ids_hash })
    const results = () =>
      (h as Harness).relay.frames
        .filter((x) => x.direction === 'from_bridge' && x.frame.type === 'session.control.result')
        .map((x) => x.frame as unknown as { id: string; control_id: string; ok: boolean; text: string })
        .filter((r) => r.control_id === f.control_id)
    await pump(() => expect(results().length).toBe(1), 6_000) // Main has not finished: the gate is still shut
    expect(results()[0]).toMatchObject({ ok: true, text: 'Main is taking it.' })
    expect((h as Harness).notes.filter((n) => n.meta.message_id === A1).length).toBeLessThanOrEqual(1)
    ;(h as Harness).relay.sendToBridge(f as never)
    await pump(() => expect(results().length).toBe(2), 6_000)
    // a replay keeps the control id and outcome in a new envelope (#717): the first id was already acked
    const { id: firstId, ts: _t0, ...first } = results()[0] as Record<string, unknown>
    const { id: replayId, ts: _t1, ...replay } = results()[1] as Record<string, unknown>
    expect(replay).toEqual(first)
    expect(replayId).not.toBe(firstId)
    release()
    await pump(() => expect(store().offer(A1)).toBeUndefined(), 6_000)
    expect(mainGot(A1)).toHaveLength(1)
  })
})

describe('R1-4 Keep waiting / Drop it on a message Main is already taking', () => {
  test('Keep waiting: the card says Main is already taking it, and the message is not marked kept', async () => {
    await hub()
    const c = await parked()
    store().stampTaken([A1], clock.now()) // a take from the line has begun
    await tap(c, 'kill')
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Main is already taking it.'), 4_000)
    expect(store().offer(A1)?.kept_at ?? null).toBeNull()
  })

  test('Drop it: the same words, and the message is not dropped', async () => {
    await hub()
    await router().route(owner(A1))
    switchOff()
    ;(h as Harness).bridge.optionCTick()
    const c = await oneCard()
    store().stampTaken([A1], clock.now())
    await tap(c, 'kill')
    await pump(() => expect(ended(c.id)?.result?.text).toBe('Main is already taking it.'), 4_000)
    expect(store().route(A1)).toBeDefined()
  })
})

describe('R1-5 the notices of a take a stop cut short', () => {
  const carry = (id: string, taken: boolean) => {
    // a stop after the claims: the claim and the hand-over row are there, the offer row says whether the owner asked
    expect(store().claim(id, 'main', clock.now())).toBe(true)
    store().beginMainHandover(id, clock.now())
    if (!taken) store().dropOffer(id)
  }

  test('a leftover of an older build (no offer row) is repeated with the old wording, never "as you asked"', async () => {
    await hub({ quiet: true })
    await parked()
    router().close()
    carry(A1, false)
    const after: Notification[] = []
    const b = new ThreadRouter(ctx(), async (n) => void after.push(n), { store: store() })
    b.resume()
    await pump(() => expect(after.filter((n) => n.meta.message_id === A1)).toHaveLength(1), 4_000)
    await pump(() => expect(systemRows().join('\n')).toContain("Thread session didn't pick this up"), 4_000)
    expect(systemRows().join('\n')).not.toContain('as you asked')
    b.close()
  })

  test('two messages of one take: one "as you asked", not one per message', async () => {
    await hub({ quiet: true })
    await parked(A1)
    await router().route(owner(B1, 'And a hotel'))
    await pastDeadline()
    await idle()
    router().close()
    store().stampTaken([A1, B1], clock.now())
    carry(A1, true)
    carry(B1, true)
    const after: Notification[] = []
    const b = new ThreadRouter(ctx(), async (n) => void after.push(n), { store: store() })
    b.resume()
    await pump(() => expect(after).toHaveLength(2), 4_000)
    await settle()
    await settle()
    expect(systemRows().filter((s) => s.includes('as you asked'))).toHaveLength(1)
    b.close()
  })
})
