// A parked message's offer card that the relay refuses (issue 2124). The owner never saw it, so nobody chose Keep waiting: the message must be
// free to be offered again. Real hub and bridge over the FakeRelay on a fake clock.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAIM_DEADLINE_MS } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { Notification } from '../src/notify.ts'
import type { ThreadRouter } from '../src/router/router.ts'
import { OFFER_EXPIRY_MS } from '../src/router/thread-offers.ts'
import { type LiveTransport, RelayRejectedError } from '../src/transport.ts'
import { type Harness, pastClaimDeadline, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(60_000))

/** The wait after a first refusal, and the longest one. */
const REFUSED_WAIT_MS = 30_000
const REFUSED_WAIT_MAX_MS = 60 * 60 * 1000
const A1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4A1'
const B1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T4B1'
let h: Harness
let clock: ReturnType<typeof fakeClock>
afterEach(async () => h?.stop())

function workers() {
  writeFileSync(
    join(h.home, 'workers.json'),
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
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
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

const router = () => h.bridge.router as ThreadRouter
const store = () => router().store
const ctx = () => h.bridge.ctx
const transport = () => ctx().transport as LiveTransport
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0))
}
const look = async () => {
  await router().offers.reconcile()
  await settle()
}
/** The first look after the wait a refusal starts. */
const lookAfter = async (ms: number) => {
  clock.advance(ms)
  await settle()
  workers()
  await look()
}
const offerCards = (state?: 'pending' | 'expired') =>
  ctx()
    .ledger.list(state)
    .filter((r) => (r.binding.payload as { thread_offer?: unknown } | undefined)?.thread_offer)
const queuedCards = () =>
  ctx()
    .store.outboxList()
    .filter((r) => r.type === 'card.create')
const refuseQueued = async () => {
  for (const r of queuedCards()) transport().onError(r.id, 'bad_frame', 'invalid card.create frame at card.title')
  await settle()
}

/** `trip` has a session that never reads; the relay is out of reach for durable frames, so a card made now is only queued. */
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
  await waitFor(() => existsSync(join(h.home, 'run', 'hub.sock')))
  workers()
  const real = transport().sendDurable.bind(transport())
  // 'away': queued exactly as LiveTransport queues it: the row is in the outbox and nobody waits for its ack.
  // 'refusing': the relay is there and turns the card down at once, as LiveTransport reports it
  let mode: 'away' | 'refusing' | 'back' = 'away'
  transport().sendDurable = async (f) => {
    if (mode === 'back' || f.type !== 'card.create') return real(f)
    if (mode === 'refusing') throw new RelayRejectedError('bad_frame', 'invalid card.create frame at card.title')
    ctx().store.outboxAdd(f.id, f.type, JSON.stringify(f), clock.now())
    return { state: 'queued' }
  }
  return { back: () => (mode = 'back'), away: () => (mode = 'away'), refusing: () => (mode = 'refusing') }
}

async function park(id: string) {
  await router().route({
    content: 'Book it',
    meta: { message_id: id, thread_id: 'trip', chat_id: 'trip', kind: 'text', trust: 'owner' },
  } as unknown as Notification)
  await pastClaimDeadline(clock, CLAIM_DEADLINE_MS + 1_000, () => workers())
  await look()
}

test('a refused offer card leaves its message free: not kept, no card, and it is offered again after the wait', async () => {
  const link = await hub()
  await park(A1)
  const first = offerCards('pending')[0]?.id as string
  expect(store().offer(A1)).toMatchObject({ card_id: first, kept_at: null })
  await refuseQueued()
  expect(ctx().ledger.get(first)?.state).toBe('expired')
  expect(store().offer(A1)).toMatchObject({ card_id: null, kept_at: null })
  link.back()
  await look()
  expect(offerCards('pending')).toHaveLength(0) // not at once
  await lookAfter(REFUSED_WAIT_MS)
  const again = offerCards('pending')
  expect(again).toHaveLength(1)
  expect(again[0]?.id).not.toBe(first)
  expect(store().offer(A1)).toMatchObject({ card_id: again[0]?.id as string, kept_at: null })
  await h.relay.expectFrame('card.create', (f) => f.card.id === again[0]?.id, { direction: 'from_bridge' })
  expect(router().offers.waitingLists().get('trip')?.count).toBe(1)
})

test('refused after it already ran out here (the relay was away for a day): the message is offered again too', async () => {
  const link = await hub()
  await park(A1)
  clock.advance(OFFER_EXPIRY_MS + 1_000)
  await settle()
  await look()
  expect(store().offer(A1)?.kept_at).not.toBeNull()
  await refuseQueued()
  expect(store().offer(A1)).toMatchObject({ card_id: null, kept_at: null })
  link.back()
  await lookAfter(REFUSED_WAIT_MS)
  expect(offerCards('pending')).toHaveLength(1)
})

test('a card that reached the owner and ran out stays kept, whatever other card is refused', async () => {
  const link = await hub()
  link.back()
  await park(A1)
  const seen = offerCards('pending')[0]?.id as string
  expect(store().offer(A1)?.card_id).toBe(seen)
  await ctx().expiry?.retire('c_01JBF3V7Q8K2M4N6P8R0S2T4ZZ')
  expect(store().offer(A1)?.card_id).toBe(seen)
  clock.advance(OFFER_EXPIRY_MS + 1_000)
  await settle()
  await look()
  expect(store().offer(A1)).toMatchObject({ card_id: seen })
  expect(store().offer(A1)?.kept_at).not.toBeNull()
  await look()
  expect(offerCards('pending')).toHaveLength(0)
})

test('a late refusal of a card the owner answered Keep waiting changes nothing', async () => {
  const link = await hub()
  link.back()
  await park(A1)
  const row = offerCards('pending')[0] as ReturnType<typeof offerCards>[number]
  const r = ctx().ledger.resolve(
    { card_id: row.id, action: 'kill', payload_hash: row.payload_hash, ts: new Date(clock.now()).toISOString() },
    clock.now(),
  )
  expect(r.ok).toBe(true)
  await look() // the look acts on a recorded answer
  const kept = store().offer(A1)?.kept_at
  expect(kept).not.toBeNull()
  await ctx().expiry?.retire(row.id)
  expect(store().offer(A1)).toMatchObject({ card_id: row.id, kept_at: kept as number })
})

const ownerLines = () =>
  h.relay.frames.filter(
    (f) => f.direction === 'from_bridge' && JSON.stringify(f).includes('A card from your agent could not be delivered'),
  ).length
const looks = async (n: number, everyMs: number) => {
  for (let i = 0; i < n; i++) await lookAfter(everyMs)
}

test('a relay that refuses every card is not asked at each look: one card and one owner line until the wait is over', async () => {
  const link = await hub()
  await park(A1)
  await refuseQueued()
  link.refusing()
  await looks(20, REFUSED_WAIT_MS / 20 - 1)
  expect(offerCards()).toHaveLength(1)
  await waitFor(() => ownerLines() > 0)
  expect(ownerLines()).toBe(1)
  expect(store().offer(A1)).toMatchObject({ card_id: null, kept_at: null })
  await looks(3, 10)
  expect(offerCards()).toHaveLength(2)
})

for (const how of ['at once', 'after it was queued'] as const)
  test(`every card refused ${how}: each wait is twice the last, up to the limit, and it never gives up`, async () => {
    const link = await hub()
    if (how === 'at once') link.refusing()
    await park(A1)
    await refuseQueued()
    let made = offerCards().length
    expect(made).toBe(1)
    for (let wait = REFUSED_WAIT_MS, i = 0; i < 9; i++, wait = Math.min(wait * 2, REFUSED_WAIT_MAX_MS)) {
      await lookAfter(wait - 1)
      expect([i, offerCards().length]).toEqual([i, made])
      await lookAfter(1)
      expect([i, offerCards().length]).toEqual([i, ++made])
      await refuseQueued()
      expect(store().offer(A1)).toMatchObject({ card_id: null, kept_at: null })
    }
    link.back()
    await lookAfter(REFUSED_WAIT_MAX_MS)
    expect(offerCards('pending')).toHaveLength(1)
  })

test('a card that could not be queued on the Mac (not a refusal) is made again at the very next look', async () => {
  const link = await hub()
  const queued = transport().sendDurable
  transport().sendDurable = async (f) => {
    if (f.type === 'card.create') throw new Error('database is locked')
    return queued(f)
  }
  await park(A1)
  expect(store().offer(A1)?.card_id).toBeNull()
  transport().sendDurable = queued
  link.back()
  await look()
  expect(offerCards('pending')).toHaveLength(1)
})

test('while one list waits after a refusal, a card whose message was read still ends', async () => {
  const link = await hub()
  link.back()
  await park(A1)
  const seen = offerCards('pending')[0]?.id as string
  expect(seen).toBeTruthy()
  link.refusing()
  await park(B1)
  await look()
  expect(offerCards('pending').map((r) => r.id)).toEqual([seen]) // it lists A1, which has no newer card
  store().supersede(A1, 'trip', clock.now(), 'dropped')
  await look() // {B1} alone is still waiting
  expect(offerCards('pending')).toHaveLength(0)
  expect(store().offer(B1)).toMatchObject({ card_id: null, kept_at: null })
})
