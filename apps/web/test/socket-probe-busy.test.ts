// @vitest-environment node
// #2054: a probe must not replace a healthy socket just because its pong is late. A big send crawling up a slow uplink holds the
// pong back behind it, and replacing the socket cuts the send off to start over. When the probe's wait ends the socket is kept if
// bytes are still waiting to leave it, an upload is running, or anything at all has arrived on it since the probe began.
// Timers are vitest's fake ones: time moves only when a test advances it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WAKE_PROBE_MS } from '../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from './helpers/fake-ws.ts'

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
let finishUpload: (() => void) | null = null

beforeEach(async () => {
  sockets = resetFakeSockets()
  finishUpload = null
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://fake.invalid/ws',
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
    isOnline: () => true,
    isVisible: () => true,
    now: () => Date.now(),
    // the upload never ends until a test says so (a slow uplink); everything else answers
    fetchImpl: ((url: string) =>
      String(url).includes('/api/media')
        ? new Promise<Response>((resolve) => {
            finishUpload = () => resolve(new Response('{}', { status: 500 }))
          })
        : Promise.resolve(new Response('{}', { status: 200 }))) as typeof fetch,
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
const online = () => win.dispatchEvent(new Event('online'))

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

  it('an upload in flight (attachments go over HTTP, not this socket) counts as alive', async () => {
    const up = client.uploadMedia(new Blob(['x']), { name: 'a.txt' }).catch(() => {})
    await vi.waitFor(() => expect(finishUpload).not.toBeNull())
    const s = last()
    online()
    advance(WAKE_PROBE_MS)
    expect(sockets).toHaveLength(1)
    expect(s.closeCalls).toBe(0)
    // the upload ends: the count goes back down, and a later probe judges the line again
    finishUpload?.()
    await up
    online()
    advance(WAKE_PROBE_MS)
    expect(sockets).toHaveLength(2)
  })

  it('the backstop: a dead link stuck with bytes buffered is still given up by the keepalive (25 s ping, 2.5 intervals)', () => {
    const s = last()
    s.bufferedAmount = 300_000
    online() // probe, never answered
    advance(WAKE_PROBE_MS)
    expect(sockets).toHaveLength(1)
    advance(25_000 * 3)
    expect(sockets).toHaveLength(2)
    expect(s.closeCalls).toBe(1)
  })
})
