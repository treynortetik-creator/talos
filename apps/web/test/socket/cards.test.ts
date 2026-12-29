// @vitest-environment node
import type { CardT, MessageT } from '@talos-app/protocol'
import { buildCard, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type ClientState, NoAnswerError, NotSentError, type TalosClientError } from '../../src/lib/client.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'
import { STAMP } from '../helpers/socket-frames.ts'

// Which cards a device drops: those of a window the relay swept, and old finished ones when the cache is saved. A card that
// a later frame may still change, or that a screen still reads, must survive both.
describe('card cache', () => {
  const LIMIT = 5 // rows and cards kept per thread in these tests
  const DAY = 86_400_000
  const FLOOR = 5000
  const iso = (ms: number) => new Date(ms).toISOString()
  const ago = (days: number, plusMs = 0) => iso(Date.now() - days * DAY + plusMs)

  let socket: FakeWs
  let storage: ReturnType<typeof createMemoryStorage>
  let client: SocketClient

  async function launch(): Promise<void> {
    client = createSocketClient({
      storage,
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      cacheLimit: LIMIT,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    socket = FakeWs.all.at(-1)!
    socket.upEmpty()
  }
  const state = (): ClientState => client.store.getState()
  const ids = () => state().cards.map((c) => c.id)

  beforeEach(async () => {
    resetFakeSockets()
    storage = createMemoryStorage()
    await launch()
  })
  afterEach(async () => {
    client.close()
  })

  const deliver = (frame: unknown) => socket.onmessage?.({ data: JSON.stringify(frame) })
  /** Sends stored frames as one catch-up page, numbered from `from + 1`. */
  async function page(from: number, frames: Record<string, unknown>[]): Promise<void> {
    const to = from + frames.length
    deliver(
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
    deliver(mkFrame('catchup.reset', { min_seq }))
    await waitFor(() => state().lastSeq === min_seq - 1, t(4000), 'reset')
  }
  async function ready(open: CardT[], server_seq: number): Promise<void> {
    const before = state().readySeq ?? 0
    deliver(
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
  /** `n` cards created 10 days ago, finished at once. */
  const oldDone = (n: number, thread = 'general') =>
    Array.from({ length: n }, (_, i) => card(ago(10, i * 60_000), thread)).map((c) => ({
      card: c,
      frames: [create(c), update(c, { state: 'done' })],
    }))

  describe('catchup.reset', () => {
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
  })

  describe('the saved cache', () => {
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
})

describe('card delivery', () => {
  let socket: FakeWs
  let client: SocketClient
  let card: CardT
  beforeEach(async () => {
    resetFakeSockets()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      isOnline: () => true,
    })
    card = buildCard({ thread_id: 'general' })
    await client.ensureDevice()
  })
  afterEach(() => client.close())
  function connect() {
    socket = FakeWs.all.at(-1)!
    socket.upEmpty()
  }
  async function online(pinned = true) {
    await client.start({ pinned })
    connect()
    socket.deliver('card.create', { card })
  }
  describe('a replayed approval request', () => {
    it('shows the card once', async () => {
      await online()
      socket.deliver('card.create', { card })
      expect(client.store.getState().cards.map((c) => c.id)).toEqual([card.id])
    })
  })

  const resolveFrames = () => socket.of('card.resolve')
  /** Starts an approval whose answer the test controls: the relay's ack is held back, so only what the test sends settles it. */
  async function approve() {
    const outcome = client.resolveCard(card.id, { action: 'primary', payloadHash: card.payload_hash }).then(
      () => null,
      (e: unknown) => e,
    )
    await waitFor(() => resolveFrames().length === 1, 2000, 'card.resolve sent')
    expect(resolveFrames()).toHaveLength(1)
    return { outcome, id: resolveFrames()[0]?.id as string }
  }

  describe('an approval cut off by the connection', () => {
    it('a socket that drops mid-resolve rejects with "Connection lost" and the card is not resent after the reconnect', async () => {
      await online()
      const { outcome } = await approve()
      socket.fail(1006)
      expect(await outcome).toBeInstanceOf(NoAnswerError)
      client.reconnect()
      connect()
      await client.sendMessage({ threadId: 'general', text: 'after reconnect' })
      expect(socket.of('message')).toHaveLength(1)
      expect(resolveFrames()).toEqual([])
    })

    it('before the device is pinned, an approval says it is waiting for the Mac and sends nothing', async () => {
      await online(false)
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
    it('approved on another device during the reconnect: stays until the Mac reports, and a retry is told it is decided', async () => {
      await online()
      client.reconnect()
      connect()
      expect(cardState()).toBe('pending')
      const { outcome, id } = await approve()
      socket.deliver('error', { ref: id, code: 'card_not_pending', message: 'card is resolved' })
      expect(((await outcome) as TalosClientError).code).toBe('card_not_pending')
      expect(cardState()).toBe('pending')
      socket.deliver('card.update', { card_id: card.id, state: 'done' })
      await waitFor(() => cardState() === 'done', 2000, 'Mac reported')
    })
  })
})
