// @vitest-environment node
// A phone pings every 25 s so its radio can rest, and checks the link at once instead when something suggests it may be dead:
// the page coming to the front and the network coming back (socket-probe.test.ts), the network changing or the shell resuming
// (here), and the owner sending something after a quiet spell (here). All of them go through the one probe, probeSocket.
// Timers are vitest's fake ones: time moves only when a test advances it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WAKE_PROBE_MS } from '../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from './helpers/fake-ws.ts'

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

describe('the network changes', () => {
  it('a change of connection type (wifi to cellular) pings at once', () => {
    net.type = 'cellular'
    net.dispatchEvent(new Event('change'))
    expect(last().of('ping')).toHaveLength(1)
  })

  it('a change of connection quality only (the bars move all day on cellular) does not ping: the radio rests', () => {
    net.effectiveType = '3g'
    net.dispatchEvent(new Event('change'))
    net.dispatchEvent(new Event('change'))
    expect(last().of('ping')).toHaveLength(0)
  })

  it('a dead link found that way is replaced after the probe window, and a live one is kept', () => {
    net.type = 'cellular'
    net.dispatchEvent(new Event('change'))
    last().pong()
    advance(WAKE_PROBE_MS * 2)
    expect(sockets).toHaveLength(1)
    net.type = 'wifi'
    net.dispatchEvent(new Event('change'))
    advance(WAKE_PROBE_MS)
    expect(sockets).toHaveLength(2)
  })

  it('closing the client takes its listeners off the network object and the document', () => {
    const off = vi.spyOn(net, 'removeEventListener')
    const offDoc = vi.spyOn(doc, 'removeEventListener')
    client.close()
    expect(off.mock.calls.map((c) => c[0])).toContain('change')
    expect(offDoc.mock.calls.map((c) => c[0])).toContain('resume')
    off.mockRestore()
    offDoc.mockRestore()
  })

  it('after the client closes, a change is not heard', () => {
    client.close()
    net.type = 'cellular'
    net.dispatchEvent(new Event('change'))
    expect(last().of('ping')).toHaveLength(0)
  })
})

describe('the app resumes', () => {
  it('the shell resume event pings at once, like coming to the front', () => {
    doc.dispatchEvent(new Event('resume'))
    expect(last().of('ping')).toHaveLength(1)
  })
})

describe('the owner sends something', () => {
  it('after a quiet spell longer than one ping interval, a message goes out and the link is probed', async () => {
    quietFor(PHONE_PING_MS + 1000)
    await client.sendMessage({ threadId: 'general', text: 'hello' })
    await vi.waitFor(() => expect(last().of('message')).toHaveLength(1))
    expect(last().of('ping')).toHaveLength(1)
  })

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

  it('a pong that is a couple of seconds old proves the link: no probe', async () => {
    quietFor(2_000)
    await client.sendMessage({ threadId: 'general', text: 'fresh' })
    await vi.waitFor(() => expect(last().of('message')).toHaveLength(1))
    expect(last().of('ping')).toHaveLength(0)
  })

  it('a pong 10 s old, well inside one 25 s interval, is not trusted: the send probes', async () => {
    quietFor(10_000)
    await client.sendMessage({ threadId: 'general', text: 'maybe dead' })
    await vi.waitFor(() => expect(last().of('message')).toHaveLength(1))
    expect(last().of('ping')).toHaveLength(1)
  })

  it('three quick sends make one probe', async () => {
    quietFor(10_000)
    for (const text of ['a', 'b', 'c']) await client.sendMessage({ threadId: 'general', text })
    await vi.waitFor(() => expect(last().of('message')).toHaveLength(3))
    expect(last().of('ping')).toHaveLength(1)
  })

  it('two sends together make one probe', async () => {
    quietFor(PHONE_PING_MS + 1000)
    await client.sendMessage({ threadId: 'general', text: 'one' })
    await client.sendMessage({ threadId: 'general', text: 'two' })
    await vi.waitFor(() => expect(last().of('message')).toHaveLength(2))
    expect(last().of('ping')).toHaveLength(1)
  })

  it('an owner request (a settings change) probes the same way', async () => {
    quietFor(PHONE_PING_MS + 1000)
    void client.patchConfig({}).catch(() => {})
    await vi.waitFor(() => expect(last().of('config.patch')).toHaveLength(1))
    expect(last().of('ping')).toHaveLength(1)
  })
})
