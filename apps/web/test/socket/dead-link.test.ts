import type { CardT } from '@talos-app/protocol'
import readyFixture from '@talos-app/protocol/fixtures/frames/ready.json'
import { buildCard, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reloadHolds, resetReloadHolds } from '../../src/lib/reloadHold.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets, type SentFrame } from '../helpers/fake-ws.ts'

// The live connection over HTTPS (#2320) and the WebSocket dialled beside it. The real client; the test plays the relay's answers and
// the WebSockets, on fake time.
describe('https link takeover', () => {
  let sockets: FakeWs[]
  let client: SocketClient
  let blocked: boolean
  let dead: boolean
  /** The relay's pong is late. */
  let quiet: boolean
  let links: number
  let sent: SentFrame[]
  let news: unknown[]
  let wake: () => void

  class Ws extends FakeWs {
    constructor() {
      super()
      if (blocked) setTimeout(() => this.fail(1006), 50)
    }
  }
  const say = (frame: unknown) => {
    news.push(JSON.stringify(frame))
    wake()
  }
  const never = new Promise<Response>(() => {})

  async function relay(path: string, init?: RequestInit): Promise<Response> {
    if (dead) return never
    if (path === '/api/link') {
      links++
      news = [] // an older link's request gets nothing more
      wake = () => {}
      return Response.json({ id: 'a'.repeat(43) })
    }
    if (path === '/api/link/send') {
      for (const text of (JSON.parse(String(init?.body)) as { frames: string[] }).frames) {
        const frame = JSON.parse(text) as SentFrame
        sent.push(frame)
        if (frame.type === 'hello') say(readyFixture)
        if (frame.type === 'ping' && !quiet) say(mkFrame('pong', { nonce: frame.nonce }))
      }
      return new Response(null, { status: 204 })
    }
    if (path === '/api/link/poll') {
      if (!news.length) {
        await new Promise<void>((r) => {
          wake = r
        })
      }
      return Response.json({ frames: news.splice(0) })
    }
    return Response.json({ device_pinned: true, has_passkey: true })
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  const connection = () => client.store.getState().connection

  beforeEach(async () => {
    sockets = resetFakeSockets()
    blocked = true
    dead = false
    quiet = false
    links = 0
    sent = []
    news = []
    wake = () => {}
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    vi.spyOn(console, 'info').mockImplementation(() => {})
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: Ws as unknown as typeof WebSocket,
      backoff: { random: () => 0.5 },
      isOnline: () => true,
      isVisible: () => true,
      fetchImpl: relay as unknown as typeof fetch,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    await pass(30_000)
    expect(connection()).toBe('online')
    expect(links).toBeGreaterThan(0)
  })
  afterEach(() => {
    client.close()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** The WebSocket the client dials beside the link, once a minute. */
  async function beside(old: FakeWs | undefined): Promise<FakeWs> {
    for (let s = 0; s < 90 && sockets.at(-1) === old; s++) await pass(1_000)
    expect(sockets.at(-1)).not.toBe(old)
    return sockets.at(-1) as FakeWs
  }

  it('a WebSocket takes over from HTTPS, but not while a tap waits for its answer', async () => {
    blocked = false
    const first = await beside(sockets.at(-1))
    let ended = false
    quiet = true
    const input = { action: 'primary', payloadHash: 'c'.repeat(64) } as const
    void client
      .resolveCard('cd_01JBF3V7Q8K2M4N6P8R0S2T4AB', input)
      .catch(() => {})
      .then(() => {
        ended = true
      })
    await vi.waitFor(() => expect(sent.some((f) => f.type === 'card.resolve')).toBe(true))
    first.up()
    await pass(100)
    expect([first.closeCalls, ended, connection()]).toEqual([1, false, 'online'])
    quiet = false
    for (const ping of sent.filter((f) => f.type === 'ping')) say(mkFrame('pong', { nonce: ping.nonce }))
    await pass(15_000) // nobody answers this tap: it ends by itself
    expect(ended).toBe(true)

    const second = await beside(first)
    second.up()
    await client.sendMessage({ threadId: 'general', text: 'hi' })
    await vi.waitFor(() => expect(second.of('message')).toHaveLength(1))
  })
})

// A reload for a new build must never take the page while a send, a Run or a card answer is in flight: the page would lose
// what it knows about it (a Run's "Sent" line, a retry button), though the Mac may already have the message (seen
// in about one run in six of an old browser test: the new worker's hand-over reloaded the page 70 ms after
// the click). The socket client marks each such send with holdReload (src/lib/reloadHold.ts) until it is saved and queued, or
// the answer has come.
describe('socket inflight holds reload', () => {
  let socket: FakeWs
  let client: SocketClient | undefined
  const holds = () => reloadHolds.getState().holds

  beforeEach(async () => {
    resetReloadHolds()
    resetFakeSockets()
  })
  afterEach(async () => {
    client?.close()
    client = undefined
  })

  async function online(storage: Storage): Promise<SocketClient> {
    const c = createSocketClient({
      storage,
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    client = c
    await c.ensureDevice()
    await c.start({ pinned: true })
    socket = FakeWs.all[0]!
    socket.upEmpty()
    return c
  }

  it('a message being signed and saved holds reloads; saved and queued, the queue holds them; the hold is gone after', async () => {
    const storage = createMemoryStorage()
    const put = storage.put.bind(storage)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    storage.put = async (store, key, value) => {
      if (store === 'outbox') {
        started.resolve()
        await release.promise
      }
      return put(store, key, value)
    }
    const c = await online(storage)
    expect(holds()).toBe(0)
    const sent = c.sendMessage({ threadId: 'general', text: 'run this', intent: 'run' })
    await started.promise
    expect(holds()).toBe(1)
    release.resolve()
    await sent
    expect(holds()).toBeGreaterThan(0)
    socket.deliver('ack', { ref: socket.of('message')[0]?.id })
    await waitFor(() => holds() === 0, 4000, 'released when the relay acked it')
  })

  it('a card answer holds reloads until its ack, and not after', async () => {
    const c = await online(createMemoryStorage())
    const card: CardT = buildCard({ thread_id: 'general' })
    socket.deliver('card.create', { card })
    await waitFor(() => c.store.getState().cards.length === 1, 2000, 'card')
    const answered = c.resolveCard(card.id, { action: 'primary', payloadHash: card.payload_hash })
    await waitFor(() => holds() === 1, 2000, 'the hold while the answer waits for its ack')
    await waitFor(() => socket.of('card.resolve').length === 1, 2000, 'approval sent')
    socket.deliver('ack', { ref: socket.of('card.resolve')[0]?.id })
    await answered
    expect(holds()).toBe(0)
  })
})
