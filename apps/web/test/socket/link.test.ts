// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { reloadHolds, resetReloadHolds } from '../../src/lib/reloadHold.ts'
import { WAKE_PROBE_MS } from '../../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

// A dial that hangs (TCP or TLS stalls, or the socket opens and `ready` never comes) is given up on by the client itself, after
// handshakeGiveUpMs (HANDSHAKE_GIVE_UP_MS, 20 s, the bridge's own limit): the same drop path the keepalive give-up runs, then a normal backoff redial. Timers are
// vitest's fake ones: time moves only when a test advances it.
describe('socket handshake timeout', () => {
  const win = new EventTarget()
  const doc = new EventTarget()
  const g = globalThis as Record<string, unknown>
  beforeAll(() => {
    g.window = win
    g.document = doc
  })
  afterAll(() => {
    g.window = undefined
    g.document = undefined
  })

  const LIMIT = 4321 // a value no other timer uses, so the pending handshake timers can be told apart; injected: tests do not wait the real 20 s
  let sockets: FakeWs[]
  let client: SocketClient
  let online = true

  beforeEach(async () => {
    sockets = resetFakeSockets()
    online = true
    resetReloadHolds()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    client = mk(LIMIT)
    await client.ensureDevice()
    await client.start({ pinned: true }) // dials: sockets[0] is connecting
  })
  afterEach(() => {
    client.close()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function mk(handshakeGiveUpMs?: number, dialGiveUpMs?: number): SocketClient {
    return createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
      isOnline: () => online,
      isVisible: () => true,
      now: () => Date.now(),
      handshakeGiveUpMs,
      dialGiveUpMs,
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    })
  }
  const last = () => sockets.at(-1) as FakeWs
  const wait = () => (client.meta.getState().retryAt ?? 0) - Date.now()
  const advance = (ms: number) => vi.advanceTimersByTime(ms)
  const status = () => client.store.getState().connection

  describe('a server refusal still in flight when the limit passes', () => {
    it.each([4401, 4403])(
      'a socket already CLOSING at the limit is left to its %i, which still stops the session',
      (code) => {
        const s = sockets[0] as FakeWs
        advance(1000)
        s.open()
        s.readyState = 2 // the relay closed it with a refusal; its close event is still on the way
        advance(LIMIT)
        expect(s.closeCalls).toBe(0) // not ours to cut short
        expect(client.meta.getState().lastCloseCode).not.toBe(4001)
        expect(sockets).toHaveLength(1)
        expect(client.meta.getState().retryAt).toBeNull()
        s.fail(code, 'refused')
        expect(status()).toBe('offline')
        expect(client.meta.getState().authFailed).toBe(true)
        advance(LIMIT * 10)
        expect(sockets).toHaveLength(1)
      },
    )
  })

  describe('no lost and no doubled messages after a timeout replacement', () => {
    it('a message queued during the hung dial goes out once, on the replacement', async () => {
      const res = await client.sendMessage({ threadId: 'general', text: 'while the dial hangs' })
      expect(res.clientMsgId).toBeTruthy()
      expect(sockets[0]?.sent).toHaveLength(0)
      advance(LIMIT) // given up on
      advance(wait())
      const next = last()
      expect(next).not.toBe(sockets[0])
      next.up()
      await vi.advanceTimersByTimeAsync(0)
      const out = next.of('message') as Array<{ id?: string; text?: string }>
      expect(out.map((f) => f.text)).toEqual(['while the dial hangs'])
      for (const f of out) next.deliver('ack', { ref: f.id })
      await vi.advanceTimersByTimeAsync(0)
      advance(LIMIT * 5)
      expect(sockets[0]?.of('message')).toHaveLength(0)
      expect(next.of('message')).toHaveLength(1)
      expect(reloadHolds.getState().holds).toBe(0) // the holds were released with the dropped socket
    })
  })
})

// The keepalive (a ping every ping_ms, the link called dead after 2.5 of them without a pong), and what an answer to it is
// worth. A socket the client closes itself must be dropped for good at that moment: the browser leaves a dead socket in
// CLOSING for tens of seconds, and until it reports the close the page must not read "online" with nothing behind it.
// Every timer here is vitest's fake one, the keepalive's interval too: time moves only when a test advances it.
describe('socket keepalive', () => {
  const win = new EventTarget()
  const g = globalThis as Record<string, unknown>
  beforeAll(() => {
    g.window = win
    g.document = new EventTarget()
  })
  afterAll(() => {
    g.window = undefined
    g.document = undefined
  })

  const PING_MS = 25_000 // the ready fixture's policy.ping_ms
  let sockets: FakeWs[]
  let client: SocketClient

  beforeEach(async () => {
    sockets = resetFakeSockets()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
      isOnline: () => true,
      now: () => Date.now(),
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(() => {
    client.close()
    vi.useRealTimers()
  })

  const last = () => sockets.at(-1) as FakeWs
  const advance = (ms: number) => vi.advanceTimersByTime(ms)

  describe('a socket the client closes itself is dropped at that moment', () => {
    it('after a sleep the first tick only pings (a held-back tick is not silence); the next on-time tick with no pong gives up', () => {
      last().up()
      vi.setSystemTime(Date.now() + 8 * 3_600_000) // asleep
      advance(PING_MS) // on waking the interval fires, hours late: it probes
      expect(last().closeCalls).toBe(0)
      expect(last().of('ping')).toHaveLength(1)
      advance(PING_MS) // on time again, and nothing answered the probe
      expect(last().closeCalls).toBe(1)
      expect(client.store.getState().connection).not.toBe('online')
    })
  })
})

// A phone pings every 25 s so its radio can rest, and checks the link at once instead when something suggests it may be dead:
// the page coming to the front and the network coming back (socket-probe.test.ts), the network changing or the shell resuming
// (here), and the owner sending something after a quiet spell (here). All of them go through the one probe, probeSocket.
// Timers are vitest's fake ones: time moves only when a test advances it.
describe('socket phone probe', () => {
  const win = new EventTarget()
  const doc = new EventTarget()
  const net = Object.assign(new EventTarget(), { type: 'wifi', effectiveType: '4g' })
  const g = globalThis as Record<string, unknown>
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  beforeAll(() => {
    g.window = win
    g.document = doc
    Object.defineProperty(globalThis, 'navigator', { value: { connection: net }, configurable: true, writable: true })
  })
  afterAll(() => {
    g.window = undefined
    g.document = undefined
    if (realNavigator) Object.defineProperty(globalThis, 'navigator', realNavigator)
    else delete g.navigator
  })

  const PHONE_PING_MS = 25_000 // the ready fixture's policy.ping_ms
  let sockets: FakeWs[]
  let client: SocketClient

  beforeEach(async () => {
    sockets = resetFakeSockets()
    net.type = 'wifi'
    net.effectiveType = '4g'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
      isOnline: () => true,
      isVisible: () => true,
      now: () => Date.now(),
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    sockets[0]?.up()
  })
  afterEach(() => {
    client.close()
    vi.useRealTimers()
  })

  const last = () => sockets.at(-1) as FakeWs
  const advance = (ms: number) => vi.advanceTimersByTime(ms)
  /** Time passes on the clock without a timer firing: a phone that slept, or a quiet spell, as far as the pong's age goes. */
  const quietFor = (ms: number) => vi.setSystemTime(Date.now() + ms)

  describe('the owner sends something', () => {
    it('a dead link found by the owner send is replaced, and the message goes out again on the new socket', async () => {
      quietFor(PHONE_PING_MS + 1000)
      const first = last()
      await client.sendMessage({ threadId: 'general', text: 'still there?' })
      await vi.waitFor(() => expect(first.of('message')).toHaveLength(1))
      advance(WAKE_PROBE_MS) // no pong
      expect(first.closeCalls).toBe(1)
      expect(sockets).toHaveLength(2)
      last().up()
      await vi.waitFor(() => expect(last().of('message')).toHaveLength(1))
    })
  })
})

// #2054: a probe must not replace a healthy socket just because its pong is late. A big send crawling up a slow uplink holds the
// pong back behind it, and replacing the socket cuts the send off to start over. When the probe's wait ends the socket is kept if
// bytes are still waiting to leave it, an upload is running, or anything at all has arrived on it since the probe began.
// Timers are vitest's fake ones: time moves only when a test advances it.
describe('socket probe busy', () => {
  const win = new EventTarget()
  const doc = new EventTarget()
  const g = globalThis as Record<string, unknown>
  beforeAll(() => {
    g.window = win
    g.document = doc
  })
  afterAll(() => {
    g.window = undefined
    g.document = undefined
  })

  let sockets: FakeWs[]
  let client: SocketClient

  beforeEach(async () => {
    sockets = resetFakeSockets()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
      isOnline: () => true,
      isVisible: () => true,
      now: () => Date.now(),
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    sockets[0]?.up()
  })
  afterEach(() => {
    client.close()
    vi.useRealTimers()
  })

  const last = () => sockets.at(-1) as FakeWs
  const advance = (ms: number) => vi.advanceTimersByTime(ms)
  const quietFor = (ms: number) => vi.setSystemTime(Date.now() + ms)

  describe('a probe that finds the link busy or answering keeps it', () => {
    it('a large send crawling up a slow uplink: still buffered past the wait, the pong comes at 12 s: one socket, sent once', async () => {
      quietFor(10_000)
      const s = last()
      s.bufferedAmount = 4_000_000
      await client.sendMessage({ threadId: 'general', text: 'big one' })
      await vi.waitFor(() => expect(s.of('message')).toHaveLength(1))
      expect(s.of('ping')).toHaveLength(1) // the send started the probe
      advance(WAKE_PROBE_MS) // 10 s, no pong, bytes still waiting
      expect(sockets).toHaveLength(1)
      expect(s.closeCalls).toBe(0)
      advance(2_000)
      s.pong() // 12 s
      advance(WAKE_PROBE_MS * 3)
      expect(sockets).toHaveLength(1)
      expect(s.of('message')).toHaveLength(1)
    })
  })
})

// 0.19: the reconnect backoff starts over only after a connection has stayed up for STABLE_MS (the bridge's own rule,
// apps/bridge/src/relay-client.ts), not at the relay's `ready`. A relay that says `ready` and then hangs up must not be
// redialled every second for ever. Timers are vitest's fake ones: time only moves when a test advances it.
describe('socket stable backoff', () => {
  const win = new EventTarget()
  const g = globalThis as Record<string, unknown>
  beforeAll(() => {
    g.window = win
    g.document = new EventTarget()
  })
  afterAll(() => {
    g.window = undefined
    g.document = undefined
  })

  const BASE = 1000
  const MAX = 30_000
  let sockets: FakeWs[]
  let client: SocketClient

  beforeEach(async () => {
    sockets = resetFakeSockets()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: BASE, maxMs: MAX, random: () => 0.5 }, // 0.5 is the middle of the jitter: the delay is exactly 2^attempt
      isOnline: () => true,
      now: () => Date.now(),
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(() => {
    client.close()
    vi.useRealTimers()
  })

  const last = () => sockets.at(-1) as FakeWs
  /** The wait the client scheduled after the last drop. */
  const wait = () => (client.meta.getState().retryAt ?? 0) - Date.now()
  /** A link that comes up, stays `upMs`, then drops; returns the wait the client chose. Then lets that wait pass (the next dial). */
  function flap(upMs: number): number {
    last().up()
    vi.advanceTimersByTime(upMs)
    last().fail(1006)
    const w = wait()
    vi.advanceTimersByTime(w)
    return w
  }

  describe('backoff reset', () => {
    it('a server that drops 10 s after ready keeps growing the wait, up to the cap', () => {
      const waits = [0, 1, 2, 3, 4, 5, 6].map(() => flap(10_000))
      // the first redial after an established link is lost is the quick one (187.5 ms at the middle of the jitter)
      expect(waits).toEqual([187.5, 2000, 4000, 8000, 16_000, 30_000, 30_000])
    })
  })
})
