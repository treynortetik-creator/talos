// @vitest-environment node
// The keepalive (a ping every ping_ms, the link called dead after 2.5 of them without a pong), and what an answer to it is
// worth. A socket the client closes itself must be dropped for good at that moment: the browser leaves a dead socket in
// CLOSING for tens of seconds, and until it reports the close the page must not read "online" with nothing behind it.
// Every timer here is vitest's fake one, the keepalive's interval too: time moves only when a test advances it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from './helpers/fake-ws.ts'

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
const wait = () => (client.meta.getState().retryAt ?? 0) - Date.now()
const advance = (ms: number) => vi.advanceTimersByTime(ms)

describe('the hello tells the relay this build can take a 5 s ping', () => {
  it('lists keepalive-late/1 (the string the relay checks before it asks for 5 s)', () => {
    last().open()
    const hello = last().of('hello')[0] as unknown as { client: { features: string[] } }
    expect(hello.client.features).toContain('keepalive-late/1')
  })
})

describe('a socket the client closes itself is dropped at that moment', () => {
  it('the keepalive gives up on a silent link: not "online" any more, and a new socket comes up promptly', () => {
    const dead = last()
    dead.up()
    advance(PING_MS * 3) // no pong for 75 s: the third tick sees more than 62.5 s of silence and gives up
    expect(dead.closeCalls).toBe(1)
    expect(client.store.getState().connection).not.toBe('online') // not stuck on online behind a CLOSING socket
    expect(client.meta.getState().retryAt).not.toBeNull()
    const n = sockets.length
    advance(wait()) // one backoff step (the link had been up past STABLE_MS, so the first)
    expect(sockets).toHaveLength(n + 1)
    expect(wait()).toBeLessThanOrEqual(0)
    last().up()
    expect(client.store.getState().connection).toBe('online')
  })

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

  it('what is waiting on the dropped socket hears it at once', async () => {
    const dead = last()
    dead.up()
    advance(PING_MS * 3 - 5000) // the request goes out shortly before the keepalive gives up
    await vi.waitFor(() => expect(client.store.getState().config).toBeTruthy())
    const outcome = client.patchConfig({}).then(
      () => 'answered',
      (e: unknown) => e,
    )
    await vi.waitFor(() => expect(dead.of('config.patch')).toHaveLength(1))
    advance(5000)
    let settled = false
    void outcome.then(() => (settled = true))
    await vi.waitFor(() => expect(settled).toBe(true))
    expect(String(await outcome)).toContain('Connection lost')
  })

  it.each([4401, 4403])('a %i from the server still stops the session, as before', (code) => {
    const s = last()
    s.up()
    s.fail(code, 'ended')
    expect(client.meta.getState().authFailed).toBe(true)
    advance(120_000)
    expect(sockets).toHaveLength(1)
  })

  it.each([4401, 4403])('a %i that arrives while the socket is closing still stops the session', (code) => {
    const s = last()
    s.up()
    s.readyState = 2 // closing
    advance(PING_MS * 3) // the keepalive does not touch a socket that is not open
    s.fail(code, 'ended')
    expect(client.meta.getState().authFailed).toBe(true)
    advance(120_000)
    expect(sockets).toHaveLength(1)
  })
})
