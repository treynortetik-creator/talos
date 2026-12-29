// @vitest-environment node
// 0.19: "back online", coming to the front, a window focus and a page restored from the back-forward cache PROBE the live
// socket (a ping, a short wait) and replace it only when nothing answers. A healthy socket is never torn down: no new
// socket, nothing re-sent, nothing rejected. Timers are vitest's fake ones: time moves only when a test advances it.
// Below it: the resume race. Back after a long absence, a second socket is dialled beside the probe; whichever proves the link
// first stays and the other is closed.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { RESUME_RACE_AFTER_MS, RESUME_RACE_GRACE_MS, WAKE_PROBE_MS } from '../src/lib/socket-constants.ts'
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

const advanceAsync = (ms: number) => vi.advanceTimersByTimeAsync(ms)

const visibility = () => doc.dispatchEvent(new Event('visibilitychange'))

/** The phone is locked for `ms`, then the page is shown again. */
async function sleepThenShow(ms: number) {
  visible = false
  visibility()
  await advanceAsync(ms)
  visible = true
  visibility()
}

/** Back after a long absence, and the grace has passed with no pong: the candidate is dialled. */
async function raced(ms: number) {
  await sleepThenShow(ms)
  await advanceAsync(RESUME_RACE_GRACE_MS)
}

const messageTexts = (s: FakeWs) => s.of('message').map((f) => f.text)

describe('the old socket is dead: the new one wins before the probe gives up', () => {
  it('the winner carries the unacked message once, and one queued meanwhile once', async () => {
    const old = sockets[0] as FakeWs
    await client.sendMessage({ threadId: 'general', text: 'written to the dying socket' })
    expect(messageTexts(old)).toEqual(['written to the dying socket'])
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    await client.sendMessage({ threadId: 'general', text: 'queued during the race' })
    cand.ready()
    await advanceAsync(0)
    expect(messageTexts(cand).sort()).toEqual(['queued during the race', 'written to the dying socket'])
    await advanceAsync(WAKE_PROBE_MS * 3)
    expect(messageTexts(cand)).toHaveLength(2) // nothing is sent again later
  })
})

describe('the old socket is alive: the probe wins', () => {
  it('its pong closes the new socket; a late ready on it changes nothing', async () => {
    const old = sockets[0] as FakeWs
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    old.pong()
    expect(cand.closeCalls).toBe(1)
    expect(old.closeCalls).toBe(0)
    cand.ready() // the browser still delivers what was already on its way
    await advanceAsync(WAKE_PROBE_MS * 3)
    expect(old.closeCalls).toBe(0)
    expect(sockets).toHaveLength(2)
    expect(cand.of('message')).toHaveLength(0)
    expect(client.store.getState().connection).toBe('online')
    await client.sendMessage({ threadId: 'general', text: 'after the race' })
    expect(messageTexts(old)).toEqual(['after the race'])
    expect(cand.of('message')).toHaveLength(0)
  })
})

describe('the reconnect rules still hold', () => {
  it.each([4401, 4403])(
    'a candidate refused with %i ends the session now: offline, authFailed, the old socket let go',
    async (code) => {
      const old = sockets[0] as FakeWs
      await raced(RESUME_RACE_AFTER_MS * 2)
      ;(sockets[1] as FakeWs).fail(code, 'session ended')
      expect(client.meta.getState().authFailed).toBe(true)
      expect(client.meta.getState().authReason).toBe('session ended')
      expect(client.store.getState().connection).toBe('offline')
      expect(old.closeCalls).toBe(1)
      await advanceAsync(WAKE_PROBE_MS * 3)
      expect(sockets).toHaveLength(2) // nothing dials again
      expect(client.store.getState().connection).toBe('offline')
    },
  )
})
