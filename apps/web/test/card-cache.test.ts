// @vitest-environment node
// Which cards a device drops: those of a window the relay swept, and old finished ones when the cache is saved. A card that
// a later frame may still change, or that a screen still reads, must survive both.
import type { CardT, MessageT } from '@talos-app/protocol'
import { buildCard, FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHome } from '../src/features/home/groups.ts'
import { orderTimelineRows } from '../src/features/threads/timelineRows.ts'
import { cardsAfterReset, cardsToSave } from '../src/lib/cardCache.ts'
import type { ClientState } from '../src/lib/client.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { STAMP } from './helpers/socket-frames.ts'

const LIMIT = 5 // rows and cards kept per thread in these tests
const DAY = 86_400_000
const FLOOR = 5000
const iso = (ms: number) => new Date(ms).toISOString()
const ago = (days: number, plusMs = 0) => iso(Date.now() - days * DAY + plusMs)

let relay: FakeRelay
let storage: ReturnType<typeof createMemoryStorage>
let client: SocketClient

async function launch(): Promise<void> {
  client = createSocketClient({
    storage,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    cacheLimit: LIMIT,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => state().connection === 'online', t(4000), 'online')
}
const state = (): ClientState => client.store.getState()
const ids = () => state().cards.map((c) => c.id)

beforeEach(async () => {
  relay = await new FakeRelay().start()
  storage = createMemoryStorage()
  await launch()
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

/** Sends stored frames as one catch-up page, numbered from `from + 1`. */
async function page(from: number, frames: Record<string, unknown>[]): Promise<void> {
  const to = from + frames.length
  relay.sendToApps(
    mkFrame('catchup.batch', {
      from_seq: from,
      to_seq: to,
      more: false,
      frames: frames.map((f, i) => ({ ...f, ...STAMP(from + 1 + i) })),
    }),
  )
  await waitFor(() => state().lastSeq === to, t(4000), 'page')
}
async function reset(min_seq = FLOOR): Promise<void> {
  relay.sendToApps(mkFrame('catchup.reset', { min_seq }))
  await waitFor(() => state().lastSeq === min_seq - 1, t(4000), 'reset')
}
async function ready(open: CardT[], server_seq: number): Promise<void> {
  const before = state().readySeq ?? 0
  relay.sendToApps(
    mkFrame('ready', {
      session_id: 'sess_again',
      policy: { max_frame_bytes: 262144, ping_ms: 25000 },
      server_seq,
      presence: { bridge_online: true, last_seen: iso(Date.now()), queue_depth: 0 },
      open_cards: open,
    }),
  )
  await waitFor(() => (state().readySeq ?? 0) > before, t(4000), 'ready')
}
type SavedCache = { cards: CardT[]; lastSeq: number }
/** Waits for the state to be saved, then opens the app again from that save. */
async function relaunch(): Promise<void> {
  const mark = state().lastSeq + 1
  client.store.setState({ lastSeq: mark })
  await vi.waitFor(
    async () => expect((await storage.get<SavedCache>('cache', 'snapshot'))?.lastSeq === mark).toBe(true),
    { timeout: t(15_000) },
  )
  client.close()
  await launch()
}

const create = (card: CardT) => mkFrame('card.create', { card })
const update = (card: CardT, fields: Record<string, unknown>) => mkFrame('card.update', { card_id: card.id, ...fields })
const decision = (action: 'primary' | 'kill' | 'revise' | 'expired', at: string) => ({
  action,
  at,
  edited: false,
  payload_hash: `sha256:${'0'.repeat(64)}`,
})
const card = (created_at: string, thread_id = 'general') => buildCard({ thread_id, created_at })
/** The history row of a card in its thread. */
const cardRow = (c: CardT, seq: number): MessageT => ({
  id: `m_${c.id}`,
  thread_id: c.thread_id,
  seq,
  author: 'agent',
  kind: 'card',
  format: 'plain',
  attachments: [],
  via: 'app',
  text: c.title,
  card_id: c.id,
  created_at: c.created_at,
})
const doneToday = () =>
  buildHome(state(), { nowMs: Date.now(), timeZone: 'UTC', localSnoozed: new Map() })
    .groups.find((g) => g.id === 'done_today')
    ?.rows.map((r) => r.id)
/** `n` cards created 10 days ago, finished at once. */
const oldDone = (n: number, thread = 'general') =>
  Array.from({ length: n }, (_, i) => card(ago(10, i * 60_000), thread)).map((c) => ({
    card: c,
    frames: [create(c), update(c, { state: 'done' })],
  }))

/** Every way a card can stand, and whether a frame may still come that changes it. */
const STANDS: Array<{ name: string; open: boolean; fields: Record<string, unknown> | null }> = [
  { name: 'pending', open: true, fields: null },
  {
    name: 'approved, no result yet',
    open: true,
    fields: { state: 'resolved', resolution: decision('primary', ago(9)) },
  },
  { name: 'resolved with no decision on it', open: true, fields: { state: 'resolved' } },
  { name: 'killed', open: false, fields: { state: 'resolved', resolution: decision('kill', ago(9)) } },
  { name: 'sent back', open: false, fields: { state: 'resolved', resolution: decision('revise', ago(9)) } },
  { name: 'ran out on the Mac', open: false, fields: { state: 'resolved', resolution: decision('expired', ago(9)) } },
  { name: 'done', open: false, fields: { state: 'done', resolution: decision('primary', ago(9)) } },
  { name: 'failed', open: false, fields: { state: 'failed', resolution: decision('primary', ago(9)) } },
  { name: 'expired', open: false, fields: { state: 'expired', reason: 'expired' } },
  { name: 'superseded', open: false, fields: { state: 'expired', reason: 'superseded' } },
]

describe('catchup.reset', () => {
  it('drops the finished cards of the swept window, and their timeline rows', async () => {
    await page(
      0,
      oldDone(60).flatMap((x) => x.frames),
    )
    expect(state().cards).toHaveLength(60)
    await reset()
    expect(state().cards).toHaveLength(0)
    expect(orderTimelineRows(state().messages.general ?? [], state().cards, Date.now())).toHaveLength(0)
  })

  it('drops nothing when the floor is below the cards (a restored relay)', async () => {
    await page(
      100,
      oldDone(25).flatMap((x) => x.frames),
    )
    await reset(1)
    expect(state().cards).toHaveLength(25)
  })

  it.each(STANDS)('a card that is $name: kept only while it may still change', async ({ open, fields }) => {
    const c = card(ago(10))
    await page(0, [create(c), ...(fields ? [update(c, fields)] : [])])
    await reset()
    expect(ids()).toEqual(open ? [c.id] : [])
    if (!open) return
    await page(FLOOR - 1, [update(c, { state: 'done', result: { ok: true, text: 'Sent', at: iso(Date.now()) } })])
    expect(state().cards.map((x) => x.state)).toEqual(['done'])
    expect(doneToday()).toEqual([c.id])
  })

  it('keeps a card this device only guessed had expired, so the decision that follows lands on it', async () => {
    const c = { ...card(ago(10)), expires_at: ago(9) }
    await page(0, [create(c)])
    await ready([], FLOOR + 1) // decided elsewhere while this device was away: not open, and past its time
    expect(state().cards.map((x) => x.state)).toEqual(['expired'])
    await reset()
    await page(FLOOR - 1, [update(c, { state: 'done', resolution: decision('primary', ago(9)) })])
    expect(state().cards.map((x) => x.state)).toEqual(['done'])
    await reset(FLOOR + 100) // now its end is known, so a later sweep takes it
    expect(ids()).toEqual([])
  })

  it('keeps what a screen still reads: finished today, linked from the inbox, or shown by a row that stays', async () => {
    const [a, b, gone] = oldDone(3)
    if (!a || !b || !gone) throw new Error('cards')
    const today = card(ago(10))
    await page(0, [
      ...[a, b, gone].flatMap(({ card: c }) => [create(c), update(c, { state: 'done' })]),
      create(today),
      update(today, { state: 'done', result: { ok: true, text: 'Sent', at: iso(Date.now()) } }),
    ])
    const row = cardRow(b.card, FLOOR)
    client.store.setState({
      inbox: [{ id: 'e1', thread: 'general', card_id: a.card.id } as never],
      messages: { general: [row] },
    })
    await reset()
    expect(ids()).toEqual([a.card.id, b.card.id, today.id])
  })

  it('a pending card keeps its place when `ready` sends its own copy', async () => {
    const c = card(ago(10))
    await page(0, [create(c)])
    await ready([c], FLOOR + 50)
    await page(FLOOR + 50, [update(c, { state: 'done' })])
    await reset()
    expect(ids()).toEqual([])
  })
})

describe('the saved cache', () => {
  it('keeps the newest finished cards of each thread, also in a thread with no messages', async () => {
    const a = oldDone(LIMIT + 7)
    const b = oldDone(LIMIT + 3, 'cards_only')
    await page(
      0,
      [...a, ...b].flatMap((x) => x.frames),
    )
    await relaunch()
    expect(ids()).toEqual([...a.slice(-LIMIT), ...b.slice(-LIMIT)].map((x) => x.card.id))
  })

  it.each(STANDS)(
    'a card that is $name, older than a full cache of finished ones: kept only while it may still change',
    async ({ open, fields }) => {
      const c = card(ago(20))
      const at = fields?.resolution
        ? { ...fields, resolution: { ...(fields.resolution as object), at: ago(19) } }
        : fields
      await page(0, [create(c), ...(at ? [update(c, at)] : []), ...oldDone(LIMIT).flatMap((x) => x.frames)])
      await relaunch()
      expect(ids().includes(c.id)).toBe(open)
      expect(state().cards).toHaveLength(LIMIT + (open ? 1 : 0))
      if (!open) return
      await page(state().lastSeq, [
        update(c, { state: 'done', result: { ok: true, text: 'Sent', at: iso(Date.now()) } }),
      ])
      expect(doneToday()).toEqual([c.id])
    },
  )

  it('keeps a card that finished today, however long ago it was made and approved', async () => {
    const c = card(ago(20))
    await page(0, [
      create(c),
      update(c, { state: 'resolved', resolution: { ...decision('primary', ago(19)), taken_at: ago(19) } }),
      update(c, { state: 'done', result: { ok: true, text: 'Sent', at: iso(Date.now()) } }),
      ...oldDone(LIMIT + 1).flatMap((x) => x.frames),
    ])
    expect(doneToday()).toEqual([c.id])
    await relaunch()
    expect(doneToday()).toEqual([c.id])
  })

  it('keeps an old finished card an inbox item or a saved message row shows', async () => {
    const [a, b, gone, ...rest] = oldDone(LIMIT + 3)
    if (!a || !b || !gone) throw new Error('cards')
    await page(
      0,
      [a, b, gone, ...rest].flatMap((x) => x.frames),
    )
    const row = cardRow(b.card, 1)
    client.store.setState({
      inbox: [{ id: 'e1', thread: 'general', card_id: a.card.id } as never],
      messages: { general: [row] },
    })
    await relaunch()
    expect(ids()).toEqual([a, b, ...rest].map((x) => x.card.id))
  })

  it('stays bounded when approved cards never get a result, and never drops a pending one', async () => {
    const approved = Array.from({ length: LIMIT + 6 }, (_, i) => card(ago(10, i * 60_000)))
    const pending = Array.from({ length: LIMIT + 2 }, (_, i) => card(ago(12, i * 60_000)))
    await page(0, [
      ...approved.flatMap((c, i) => [
        create(c),
        update(c, { state: 'resolved', resolution: decision('primary', ago(9, i * 60_000)) }),
      ]),
      ...pending.map(create),
    ])
    await relaunch()
    expect(ids()).toEqual([...approved.slice(-LIMIT), ...pending].map((c) => c.id))
  })
})

it('a tap that came too late for a 3-day-old card: the card stays for two days after its expiry', () => {
  const now = Date.now()
  const late = (ended: number) =>
    ({
      ...buildCard({ thread_id: 'general', created_at: iso(now - 3 * DAY), expires_at: iso(now - ended) }),
      state: 'expired',
      reason: 'mac_offline_too_long',
      seq: 10,
    }) as unknown as CardT
  const none = { messages: {}, inbox: [] }
  const fresh = late(DAY / 24)
  expect(cardsToSave([fresh], none, now, 0)).toEqual([fresh])
  expect(cardsAfterReset([fresh], FLOOR, none, now)).toEqual([fresh])
  const old = late(2.5 * DAY)
  expect(cardsToSave([old], none, now, 0)).toEqual([])
  expect(cardsAfterReset([old], FLOOR, none, now)).toEqual([])
  // the relay's time counts, not the card's own
  const relay = (own: number, theirs: number) =>
    ({ ...late(own), relay_expires_at: iso(now - theirs) }) as unknown as CardT
  const kept = relay(2.5 * DAY, DAY / 24)
  expect(cardsToSave([kept], none, now, 0)).toEqual([kept])
  expect(cardsToSave([relay(DAY / 24, 2.5 * DAY)], none, now, 0)).toEqual([])
})
