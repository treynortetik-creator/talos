// @vitest-environment node
// 0.19: "back online", coming to the front, a window focus and a page restored from the back-forward cache PROBE the live
// socket (a ping, a short wait) and replace it only when nothing answers. A healthy socket is never torn down: no new
// socket, nothing re-sent, nothing rejected. Timers are vitest's fake ones: time moves only when a test advances it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoAnswerError, NotSentError } from '../src/lib/client.ts'
import { WAKE_PROBE_MS } from '../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { FakeWs, resetFakeSockets, sentOn } from './helpers/fake-ws.ts'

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
let online = true
let visible = true

beforeEach(async () => {
  sockets = resetFakeSockets()
  online = true
  visible = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://fake.invalid/ws',
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
    isOnline: () => online,
    isVisible: () => visible,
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
const hellos = () => sentOn('hello').length

/** The ways a person comes back to the page. Each one must probe, never replace. */
const TRIGGERS: Record<string, () => void> = {
  online: () => win.dispatchEvent(new Event('online')),
  'coming to the front': () => doc.dispatchEvent(new Event('visibilitychange')),
  focus: () => win.dispatchEvent(new Event('focus')),
  'a page restored from the back-forward cache': () =>
    win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true })),
}

async function sendOne(text: string) {
  const res = await client.sendMessage({ threadId: 'general', text })
  return res.clientMsgId
}

describe.each(Object.entries(TRIGGERS))('%s, healthy socket', (_name, trigger) => {
  it('keeps the socket: one ping, no new socket, nothing re-sent, nothing rejected', async () => {
    await sendOne('already on the wire')
    const s = last()
    const connection = client.store.getState().connection
    expect(s.of('message')).toHaveLength(1)
    const failed = vi.fn()
    const request = client.patchConfig({}).catch(failed) // waits for the Mac's answer on this socket
    await vi.waitFor(() => expect(s.of('config.patch')).toHaveLength(1))
    trigger()
    expect(sockets).toHaveLength(1)
    expect(s.of('ping')).toHaveLength(1)
    s.pong()
    advance(WAKE_PROBE_MS * 4)
    expect(sockets).toHaveLength(1)
    expect(s.closeCalls).toBe(0)
    expect(s.of('message')).toHaveLength(1) // not written a second time
    expect(hellos()).toBe(1)
    expect(client.store.getState().connection).toBe(connection)
    expect(failed).not.toHaveBeenCalled()
    void request
  })
})

describe.each(Object.entries(TRIGGERS))('%s, dead socket', (_name, trigger) => {
  it('replaces it once, WAKE_PROBE_MS after the ping, and dials at once', () => {
    const s = last()
    trigger()
    advance(WAKE_PROBE_MS - 1)
    expect(sockets).toHaveLength(1)
    advance(1)
    expect(s.closeCalls).toBe(1)
    expect(sockets).toHaveLength(2) // dialled now, not after a backoff wait
    expect(client.store.getState().connection).toBe('connecting')
    last().up()
    expect(hellos()).toBe(2)
    expect(client.store.getState().connection).toBe('online')
  })
})

const trigger = (name: string) => (TRIGGERS[name] as () => void)()

describe('no lost and no doubled messages across a replacement', () => {
  it('a message written to the dead socket and one queued during the gap each go out once on the new one', async () => {
    const m1 = await sendOne('written to the dying socket')
    const first = last()
    const bytes1 = first.of('message')[0]
    trigger('online')
    advance(WAKE_PROBE_MS) // dead: replaced, the new socket is still connecting
    const gap = last()
    expect(gap).not.toBe(first)
    await sendOne('queued while reconnecting') // no ready yet: it waits in the outbox
    expect(gap.sent).toHaveLength(0)
    const seq = client.store.getState().lastSeq
    gap.up()
    await vi.advanceTimersByTimeAsync(0)
    const hello = gap.of('hello')[0] as { last_seq?: number }
    expect(hello.last_seq).toBe(seq) // resumes from what the old socket delivered
    const out = gap.of('message') as Array<{ id?: string; text?: string }>
    expect(out.map((f) => f.text).sort()).toEqual(['queued while reconnecting', 'written to the dying socket'])
    expect(JSON.stringify(out.find((f) => f.text === 'written to the dying socket'))).toBe(JSON.stringify(bytes1)) // same bytes
    // acked: nothing is sent again, on any later event
    for (const f of out) gap.deliver('ack', { ref: f.id })
    trigger('online')
    gap.pong()
    advance(WAKE_PROBE_MS * 3)
    expect(gap.of('message')).toHaveLength(2)
    expect(m1).toBeTruthy()
  })

  it('a request waiting on the socket is rejected when the dead socket is replaced, and not before', async () => {
    const thread = client.store.getState().threads[0]
    const outcome = client.patchConfig({ threads: thread ? [{ ...thread, order: 1 }] : [] }).then(
      () => 'answered',
      (e: unknown) => e,
    )
    await vi.waitFor(() => expect(last().of('config.patch')).toHaveLength(1))
    trigger('online')
    advance(WAKE_PROBE_MS - 1)
    let settled = false
    void outcome.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toBe(false)
    advance(1)
    expect(await outcome).toBeInstanceOf(NoAnswerError)
  })
})

describe('the probe ends with the socket', () => {
  it('close() (sign-out) during a probe leaves nothing behind', () => {
    trigger('online')
    client.close()
    expect(vi.getTimerCount()).toBe(0)
    advance(WAKE_PROBE_MS * 2)
    expect(sockets).toHaveLength(1)
  })

  it('a refused session (4401) stays stopped: no trigger dials', () => {
    last().fail(4401, 'session ended')
    expect(client.meta.getState().authFailed).toBe(true)
    for (const t of Object.values(TRIGGERS)) t()
    advance(60_000)
    expect(sockets).toHaveLength(1)
  })
})

describe('what the person is shown', () => {
  it('a replacement that cannot be dialled shows unreachable with a retry time, not online', () => {
    trigger('online')
    advance(WAKE_PROBE_MS)
    last().fail(1006) // the new dial is refused
    expect(client.store.getState().connection).toBe('unreachable')
    expect(client.meta.getState().retryAt).not.toBeNull()
  })
})

// ---- review of 0.19 -----------------------------------------------------------------------------------------------------

/** A client whose first socket never came up: the dial is still going. */
async function dialling() {
  client.close()
  sockets = resetFakeSockets()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://fake.invalid/ws',
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
    isOnline: () => online,
    isVisible: () => visible,
    now: () => Date.now(),
    handshakeGiveUpMs: 1e9, // these tests are about the triggers; the handshake timer has its own file
    fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  expect(sockets).toHaveLength(1)
}

describe('a dial that is not up yet gets DIAL_GIVE_UP_MS, not the probe window', () => {
  it('a 4 s handshake under focus events every 2 s connects, on the one socket', async () => {
    await dialling()
    advance(2000)
    trigger('focus')
    advance(2000)
    trigger('focus') // 4 s: the handshake ends right after
    sockets[0]?.up()
    advance(2000)
    trigger('focus')
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.closeCalls).toBe(0)
    expect(client.store.getState().connection).toBe('online')
  })
})

describe('with no socket, coming back dials at once at most once per EAGER_DIAL_MS', () => {
  it('a refused outage makes no dial storm and no /api/me storm', async () => {
    const asked = vi.fn(async () => new Response('{}', { status: 200 }))
    client.close()
    sockets = resetFakeSockets()
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 20_000, maxMs: 30_000, random: () => 0.5 }, // a retry that is far away
      isOnline: () => online,
      isVisible: () => visible,
      now: () => Date.now(),
      fetchImpl: asked as unknown as typeof fetch,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    sockets[0]?.fail(1006)
    for (let i = 0; i < 40; i++) {
      advance(500) // 20 s of focus and visibility events, half a second apart
      trigger(i % 2 ? 'focus' : 'coming to the front')
      sockets.at(-1)?.fail(1006)
    }
    expect(sockets.length).toBeLessThanOrEqual(5) // the first, one per EAGER_DIAL_MS (two), the retry
    expect(asked.mock.calls.length).toBeLessThanOrEqual(3)
  })
})

describe('a closing socket is left to finish', () => {
  it('a 4401 that arrives while the socket is closing still stops the session', () => {
    const s = last()
    s.readyState = 2
    for (const t of Object.values(TRIGGERS)) t()
    s.fail(4401, 'session ended')
    expect(client.meta.getState().authFailed).toBe(true)
    for (const t of Object.values(TRIGGERS)) t()
    advance(120_000)
    expect(sockets).toHaveLength(1)
  })
})

describe('a request is not sent into a socket that went while it was being signed', () => {
  it('sendOwnerFrame fails as not sent, at once', async () => {
    const s = last()
    const outcome = client.sendOwnerFrame?.({ type: 'session.control', thread_id: 'general', action: 'stop' }).then(
      () => 'sent',
      (e: unknown) => e,
    )
    s.fail(1006) // signing is still going
    let settled = false
    void outcome?.then(() => (settled = true))
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => expect(settled).toBe(true))
    expect(await outcome).toBeInstanceOf(NotSentError)
    expect(s.of('session.control')).toHaveLength(0)
  })
})
