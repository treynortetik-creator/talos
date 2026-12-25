// @vitest-environment node
import { type CardT, type MessageT, newId } from '@talos-app/protocol'
import { buildCard, FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHome } from '../../src/features/home/groups.ts'
import { orderTimelineRows } from '../../src/features/threads/timelineRows.ts'
import { cardsAfterReset, cardsToSave } from '../../src/lib/cardCache.ts'
import { type ClientState, NoAnswerError, NotSentError, TalosClientError } from '../../src/lib/client.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { STAMP } from '../helpers/socket-frames.ts'

// Which cards a device drops: those of a window the relay swept, and old finished ones when the cache is saved. A card that
// a later frame may still change, or that a screen still reads, must survive both.
describe('card cache', () => {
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
  const update = (card: CardT, fields: Record<string, unknown>) =>
    mkFrame('card.update', { card_id: card.id, ...fields })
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

    it('older than a full cache of finished ones, only the cards that may still change are kept', async () => {
      const cards = STANDS.map(({ name, open, fields }, i) => {
        const res = fields?.resolution
        const at = res ? { ...fields, resolution: { ...(res as object), at: ago(19) } } : fields
        return { name, open, at, c: card(ago(20, i * 60_000)) }
      })
      await page(0, [
        ...cards.flatMap(({ c, at }) => [create(c), ...(at ? [update(c, at)] : [])]),
        ...oldDone(LIMIT).flatMap((x) => x.frames),
      ])
      await relaunch()
      const kept = cards.filter(({ c }) => ids().includes(c.id))
      expect(kept.map((x) => x.name)).toEqual(cards.filter((x) => x.open).map((x) => x.name))
      expect(state().cards).toHaveLength(LIMIT + kept.length)
    })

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
})

// The bridge resends an unacked card.create, so an app can be handed the same card id twice (a second frame, or a catch-up
// after the live one). The card list must hold one card for that id.
describe('card create twice', () => {
  let relay: FakeRelay
  let client: SocketClient

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  describe('the same card.create applied twice', () => {
    it('leaves one card for that id, with the other card after it', async () => {
      const x = buildCard({ thread_id: 'general' })
      const y = buildCard({ thread_id: 'general' })
      relay.sendToApps(mkFrame('card.create', { card: x }))
      relay.sendToApps(mkFrame('card.create', { card: x }))
      relay.sendToApps(mkFrame('card.create', { card: y }))
      await waitFor(() => client.store.getState().cards.some((c) => c.id === y.id), 2000, 'the later card')
      expect(client.store.getState().cards.map((c) => c.id)).toEqual([x.id, y.id])
    })
  })
})

// A card the owner killed or sent back for changes must sit where the owner acted on it, on every device, whichever Mac
// build sent the update (an older one never closed such a card) and across a reconnect.
describe('card placement sync', () => {
  let relay: FakeRelay
  let clients: SocketClient[]

  const open = async (): Promise<SocketClient> => {
    const c = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    clients.push(c)
    await c.ensureDevice()
    await c.start({ pinned: true })
    await waitFor(() => c.store.getState().connection === 'online', 4000, 'online')
    return c
  }

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    clients = []
  })
  afterEach(async () => {
    for (const c of clients) c.close()
    await relay.stop()
  })

  const T0 = Date.UTC(2026, 9, 31, 12, 0)
  const at = (min: number) => new Date(T0 + min * 60_000)
  const reply = (text: string, min: number) =>
    relay.sendToApps(
      mkFrame('reply', {
        message: {
          id: newId('m'),
          thread_id: 'general',
          author: 'agent',
          kind: 'text',
          text,
          format: 'plain',
          attachments: [],
          via: 'app',
          seq: 100 + min, // the relay stamps every stored message
          created_at: at(min).toISOString(),
        },
      }),
    )
  const resolution = (action: 'kill' | 'revise' | 'primary', min: number) => ({
    action,
    at: at(min).toISOString(),
    edited: false,
    payload_hash: 'sha256:x',
  })
  const view = (c: SocketClient) => {
    const s = c.store.getState()
    const rows = orderTimelineRows(s.messages.general ?? ([] as MessageT[]), s.cards, T0 + 600 * 60_000)
    return rows.map((r) => r.message?.text ?? (r.card ? `card:${r.card.state}` : '?'))
  }

  describe('a decided card keeps its place across devices, Mac builds and reconnects', () => {
    for (const sends of [
      ['an older Mac (leaves the card resolved)', 'resolved'],
      ['a current Mac (closes the card)', 'done'],
    ] as const) {
      it(`${sends[0]}: both devices put a revised card at the time of the tap, before the newer reply`, async () => {
        const a = await open()
        const b = await open()
        const card: CardT = buildCard({ thread_id: 'general' }, at(0))
        relay.sendToApps(mkFrame('card.create', { card }))
        reply('before', 1)
        relay.sendToApps(
          mkFrame('card.update', { card_id: card.id, state: 'resolved', resolution: resolution('revise', 2) }),
        )
        if (sends[1] === 'done')
          relay.sendToApps(
            mkFrame('card.update', { card_id: card.id, state: 'done', resolution: resolution('revise', 2) }),
          )
        reply('after', 3)
        for (const c of [a, b])
          await waitFor(() => (c.store.getState().messages.general?.length ?? 0) === 2, 3000, 'both messages')
        for (const c of [a, b]) {
          expect(view(c)).toEqual(['before', `card:${sends[1]}`, 'after'])
          expect(c.store.getState().cards[0]?.resolution?.action).toBe('revise')
        }
      })
    }

    it('a card still pending stays last, and moves into place the moment it is decided', async () => {
      const c = await open()
      const card = buildCard({ thread_id: 'general' }, at(0))
      relay.sendToApps(mkFrame('card.create', { card }))
      reply('later', 5)
      await waitFor(() => (c.store.getState().messages.general?.length ?? 0) === 1, 3000, 'message')
      expect(view(c)).toEqual(['later', 'card:pending'])
      relay.sendToApps(mkFrame('card.update', { card_id: card.id, state: 'done', resolution: resolution('kill', 6) }))
      await waitFor(() => c.store.getState().cards[0]?.state === 'done', 3000, 'done')
      reply('newest', 9)
      await waitFor(() => (c.store.getState().messages.general?.length ?? 0) === 2, 3000, 'newest')
      expect(view(c)).toEqual(['later', 'card:done', 'newest'])
    })
  })
})

// A device that held a card as pending, then reconnects after the card was decided elsewhere: `ready` lists open cards
// only, and the catch-up `card.update` only changes a card the device still holds. The card must not vanish.
describe('card reconnect', () => {
  let relay: FakeRelay
  let client: SocketClient

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  const ready = (open: CardT[]) =>
    relay.sendToApps(
      mkFrame('ready', {
        session_id: 'sess_reconnect',
        policy: { max_frame_bytes: 262144, ping_ms: 25000 },
        server_seq: 99,
        presence: { bridge_online: true, last_seen: new Date().toISOString(), queue_depth: 0 },
        open_cards: open,
      }),
    )

  describe('a card held as pending across a reconnect', () => {
    it('is kept as it was when ready no longer lists it (not past its time), and the catch-up update then sets its real state', async () => {
      const card = buildCard({ thread_id: 'general' })
      relay.sendToApps(mkFrame('card.create', { card }))
      await waitFor(() => client.store.getState().cards.length === 1, 2000, 'card')
      expect(client.store.getState().cards[0]?.state).toBe('pending')

      ready([])
      await waitFor(() => (client.store.getState().readySeq ?? 0) >= 2, 2000, 'second ready')
      const kept = client.store.getState().cards
      expect(kept.map((c) => c.id)).toEqual([card.id])
      expect(kept[0]?.state).toBe('pending') // the relay may have resolved it with no card.update: not expired by absence

      relay.sendToApps(mkFrame('card.update', { card_id: card.id, state: 'done' }))
      await waitFor(() => client.store.getState().cards[0]?.state === 'done', 2000, 'done')
    })

    it('a card still open stays pending, and a card the device never held arrives from open_cards', async () => {
      const held = buildCard({ thread_id: 'general' })
      const fresh = buildCard({ thread_id: 'general' })
      relay.sendToApps(mkFrame('card.create', { card: held }))
      await waitFor(() => client.store.getState().cards.length === 1, 2000, 'card')
      ready([held, fresh])
      await waitFor(() => client.store.getState().cards.length === 2, 2000, 'both')
      expect(client.store.getState().cards.map((c) => c.state)).toEqual(['pending', 'pending'])
    })
  })
})

// A card approval on the real socket client against FakeRelay, when it is refused or never answered. `card.resolve` is
// never queued or resent, so each of these must reject once, at once, and leave the card as it was.
describe('socket card resolve', () => {
  let relay: FakeRelay
  let client: SocketClient
  let card: CardT

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    card = buildCard({ thread_id: 'general' })
  })
  afterEach(async () => {
    vi.useRealTimers()
    client.close()
    await relay.stop()
  })

  async function online() {
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    relay.sendToApps(mkFrame('card.create', { card }))
    await waitFor(() => client.store.getState().cards.length === 1, 2000, 'card')
  }

  const resolveFrames = () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'card.resolve')

  /** Starts an approval whose answer the test controls: the relay's ack is held back, so only what the test sends settles it. */
  async function approve(heldTimers = false) {
    relay.swallowAcks = true
    const outcome = client.resolveCard(card.id, { action: 'primary', payloadHash: card.payload_hash }).then(
      () => null,
      (e: unknown) => e,
    )
    // waitFor runs on setTimeout, which a test holding the client's timers back has stopped: yield to the sockets instead
    if (heldTimers)
      for (let i = 0; i < 5000 && resolveFrames().length === 0; i++) await new Promise((r) => setImmediate(r))
    else await waitFor(() => resolveFrames().length === 1, 2000, 'card.resolve sent')
    expect(resolveFrames()).toHaveLength(1)
    return { outcome, id: resolveFrames()[0]?.raw.id as string }
  }

  const stillPending = () => expect(client.store.getState().cards.find((c) => c.id === card.id)?.state).toBe('pending')

  describe('a refused card approval', () => {
    it.each([
      ['card_hash_mismatch', 'the card changed since it was rendered'],
      ['card_not_pending', 'card is done'],
      ['card_expired', 'card expired'],
      ['mac_offline', 'Your Mac is offline.'],
    ] as const)('%s from the relay rejects with that code and message, once', async (code, message) => {
      await online()
      const { outcome, id } = await approve()
      relay.sendToApps(mkFrame('error', { ref: id, code, message }))
      const err = await outcome
      expect(err).toBeInstanceOf(TalosClientError)
      expect((err as TalosClientError).code).toBe(code)
      expect((err as TalosClientError).message).toBe(message)
      // the relay answered, so it is neither "sent, no answer" nor "never sent": its own words say what happened
      expect(err).not.toBeInstanceOf(NoAnswerError)
      expect(err).not.toBeInstanceOf(NotSentError)
      stillPending()
      expect(resolveFrames()).toHaveLength(1)
      // nothing was put in the thread for the owner to read as a message, and the device is still trusted
      expect(client.store.getState().messages.general ?? []).toEqual([])
      expect(client.store.getState().devicePinned).toBe(true)
    })

    it('a late answer to an approval that already failed changes nothing', async () => {
      await online()
      const { outcome, id } = await approve()
      relay.sendToApps(mkFrame('error', { ref: id, code: 'card_expired', message: 'card expired' }))
      await outcome
      relay.sendToApps(mkFrame('ack', { ref: id, seq: 99 }))
      relay.sendToApps(mkFrame('error', { ref: id, code: 'mac_offline', message: 'Your Mac is offline.' }))
      await new Promise((r) => setTimeout(r, 50))
      stillPending()
      expect(client.store.getState().connection).toBe('online')
    })
  })

  describe('an approval nobody answers', () => {
    it('gives up with "did not answer" once the wait ends, and never sends it again', async () => {
      await online()
      // only the client's timers are held back; the sockets stay real
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const { outcome } = await approve(true)
      let settled = false
      void outcome.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(1000)
      expect(settled).toBe(false) // it is still waiting, not failed early
      // run on to the first timer that settles it; the wait is whatever the client holds, not a number this test knows
      for (let i = 0; i < 60 && !settled; i++) await vi.advanceTimersByTimeAsync(1000)
      const err = await outcome
      expect(err).toBeInstanceOf(TalosClientError)
      expect((err as TalosClientError).code).toBe('internal')
      expect((err as TalosClientError).message).toBe('Talos did not answer. Try again.')
      expect(err).toBeInstanceOf(NoAnswerError) // it left the phone; whether it ran is unknown
      stillPending()
      vi.useRealTimers()
      await new Promise((r) => setTimeout(r, 50))
      expect(resolveFrames()).toHaveLength(1)
    })
  })

  describe('an approval cut off by the connection', () => {
    it('a socket that drops mid-resolve rejects with "Connection lost" and the card is not resent after the reconnect', async () => {
      await online()
      const { outcome } = await approve()
      relay.dropApps()
      const err = await outcome
      expect(err).toBeInstanceOf(TalosClientError)
      expect((err as TalosClientError).code).toBe('internal')
      expect((err as TalosClientError).message).toBe('Connection lost')
      expect(err).toBeInstanceOf(NoAnswerError)
      relay.swallowAcks = false
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'back online')
      await new Promise((r) => setTimeout(r, 100))
      expect(resolveFrames()).toHaveLength(1)
    })

    it('close() while it is in flight rejects it as sent with no answer', async () => {
      await online()
      const { outcome } = await approve()
      client.close()
      const err = await outcome
      expect((err as TalosClientError).message).toBe('Closed')
      expect(err).toBeInstanceOf(NoAnswerError)
    })

    it('while the socket is down, an approval fails at once as offline and sends nothing', async () => {
      await online()
      // keep the client from reconnecting so the gap stays open
      client.close()
      const err = await client
        .resolveCard(card.id, { action: 'primary', payloadHash: card.payload_hash })
        .catch((e) => e)
      expect(err).toBeInstanceOf(TalosClientError)
      expect((err as TalosClientError).code).toBe('internal')
      expect((err as TalosClientError).message).toBe("You're offline.")
      expect(err).toBeInstanceOf(NotSentError) // it never left the phone
      expect(resolveFrames()).toHaveLength(0)
    })

    it('before the device is pinned, an approval says it is waiting for the Mac and sends nothing', async () => {
      await client.ensureDevice()
      await client.start({ pinned: false })
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
      const err = await client
        .resolveCard(card.id, { action: 'primary', payloadHash: card.payload_hash })
        .catch((e) => e)
      expect((err as TalosClientError).code).toBe('device_not_pinned')
      expect(err).toBeInstanceOf(NotSentError)
      expect(resolveFrames()).toHaveLength(0)
    })
  })

  describe('a card the relay leaves out of ready', () => {
    // The relay moves a card to resolved when it stores a decision and sends no card.update then, so a card missing from
    // `open_cards` may be decided, not expired. It is only called expired once its own time has passed.
    const cardState = () => client.store.getState().cards.find((c) => c.id === card.id)?.state
    const reconnect = async () => {
      relay.dropApps()
      await waitFor(() => client.store.getState().connection !== 'online', 2000, 'dropped')
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'back online')
    }

    it('is left exactly as it was while it is not past expires_at', async () => {
      await online()
      const before = client.store.getState().cards.find((c) => c.id === card.id)
      await reconnect()
      expect(client.store.getState().readySeq).toBeGreaterThanOrEqual(2) // the second ready did not list it
      expect(client.store.getState().cards.find((c) => c.id === card.id)).toEqual(before)
    })

    it('does flip to expired once it is past expires_at', async () => {
      card = buildCard({ thread_id: 'general', expires_at: new Date(Date.now() - 60_000).toISOString() })
      await online()
      await reconnect()
      expect(cardState()).toBe('expired')
    })

    it('approved on another device during the reconnect: stays until the Mac reports, and a retry is told it is decided', async () => {
      await online()
      await reconnect()
      expect(cardState()).toBe('pending')
      const { outcome, id } = await approve()
      relay.sendToApps(mkFrame('error', { ref: id, code: 'card_not_pending', message: 'card is resolved' }))
      expect(((await outcome) as TalosClientError).code).toBe('card_not_pending')
      expect(cardState()).toBe('pending')
      relay.sendToApps(mkFrame('card.update', { card_id: card.id, state: 'done' }))
      await waitFor(() => cardState() === 'done', 2000, 'Mac reported')
    })
  })
})
