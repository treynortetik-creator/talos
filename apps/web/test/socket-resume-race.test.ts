// @vitest-environment node
// The resume race: the page comes back after a long absence, the probe of the old socket is out, and a second socket is
// dialled beside it. Whichever proves the link first (the pong of the probe, or the new socket's `ready`) stays; the other is
// closed. Fake sockets and fake timers: time moves only when a test moves it (socket-probe.test.ts has the probe itself).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { RESUME_RACE_AFTER_MS, RESUME_RACE_GRACE_MS, WAKE_PROBE_MS } from '../src/lib/socket-constants.ts'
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

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const hellos = () => sentOn('hello').length
const pings = () => sentOn('ping').length
const visibility = () => doc.dispatchEvent(new Event('visibilitychange'))
/** The phone is locked for `ms`, then the page is shown again. */
async function sleepThenShow(ms: number) {
  visible = false
  visibility()
  await advance(ms)
  visible = true
  visibility()
}
/** Back after a long absence, and the grace has passed with no pong: the candidate is dialled. */
async function raced(ms: number) {
  await sleepThenShow(ms)
  await advance(RESUME_RACE_GRACE_MS)
}
const messageTexts = (s: FakeWs) => s.of('message').map((f) => f.text)

describe('the old socket is dead: the new one wins before the probe gives up', () => {
  it('opens a second socket beside the probe, takes over on its ready, and closes the old one', async () => {
    const old = sockets[0] as FakeWs
    await raced(RESUME_RACE_AFTER_MS * 6)
    expect(pings()).toBe(1)
    expect(sockets).toHaveLength(2) // dialled at once, with the probe still out
    const cand = sockets[1] as FakeWs
    expect(old.closeCalls).toBe(0) // the old one is judged by its probe, not yet by the new dial
    await advance(1000)
    cand.up()
    expect(client.store.getState().connection).toBe('online')
    expect(old.closeCalls).toBe(1)
    expect(cand.closeCalls).toBe(0)
    expect(hellos()).toBe(2) // the old session's and this one's: one live
    // the probe's timer ended with the old socket: nothing more happens at its deadline
    await advance(WAKE_PROBE_MS * 3)
    expect(sockets).toHaveLength(2)
    expect(cand.closeCalls).toBe(0)
    expect(client.store.getState().connection).toBe('online')
  })

  it('the winner carries the unacked message once, and one queued meanwhile once', async () => {
    const old = sockets[0] as FakeWs
    await client.sendMessage({ threadId: 'general', text: 'written to the dying socket' })
    expect(messageTexts(old)).toEqual(['written to the dying socket'])
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    await client.sendMessage({ threadId: 'general', text: 'queued during the race' })
    cand.ready()
    await advance(0)
    expect(messageTexts(cand).sort()).toEqual(['queued during the race', 'written to the dying socket'])
    await advance(WAKE_PROBE_MS * 3)
    expect(messageTexts(cand)).toHaveLength(2) // nothing is sent again later
  })

  it('the probe deadline passes while the candidate is still dialling: it is kept as the dial, not killed', async () => {
    const old = sockets[0] as FakeWs
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    await advance(WAKE_PROBE_MS - RESUME_RACE_GRACE_MS)
    expect(old.closeCalls).toBe(1)
    expect(cand.closeCalls).toBe(0)
    expect(sockets).toHaveLength(2) // no fresh dial
    expect(client.store.getState().connection).toBe('connecting')
    cand.up()
    expect(client.store.getState().connection).toBe('online')
    expect(hellos()).toBe(2)
  })

  it('the old socket closing for real (1006) while the candidate is still connecting hands the dial to it', async () => {
    const old = sockets[0] as FakeWs
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    await client.sendMessage({ threadId: 'general', text: 'in flight' })
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs // still CONNECTING: it has not opened
    expect(cand.readyState).toBe(0)
    old.fail(1006)
    expect(sockets).toHaveLength(2) // no fresh dial
    expect(cand.closeCalls).toBe(0)
    expect(client.meta.getState().retryAt).toBeNull() // no backoff wait
    expect(client.store.getState().connection).toBe('connecting')
    cand.up() // the hello goes out once it opens
    await advance(0)
    expect(cand.of('hello')).toHaveLength(1)
    expect(messageTexts(cand)).toEqual(['in flight']) // once
    expect(client.store.getState().connection).toBe('online')
    await advance(WAKE_PROBE_MS * 3)
    expect(sockets).toHaveLength(2)
    expect(messageTexts(cand)).toHaveLength(1)
    expect(log.mock.calls.filter((x) => String(x[0]).includes('relay link closed'))).toHaveLength(0)
    log.mockRestore()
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
    await advance(WAKE_PROBE_MS * 3)
    expect(old.closeCalls).toBe(0)
    expect(sockets).toHaveLength(2)
    expect(cand.of('message')).toHaveLength(0)
    expect(client.store.getState().connection).toBe('online')
    await client.sendMessage({ threadId: 'general', text: 'after the race' })
    expect(messageTexts(old)).toEqual(['after the race'])
    expect(cand.of('message')).toHaveLength(0)
  })
})

describe.each([
  ['the pong first', true],
  ['the ready first', false],
])('both answer: %s', (_name, pongFirst) => {
  it('exactly one socket is kept, and the unacked message goes out once on it', async () => {
    const old = sockets[0] as FakeWs
    await client.sendMessage({ threadId: 'general', text: 'in flight' })
    await raced(RESUME_RACE_AFTER_MS * 6)
    const cand = sockets[1] as FakeWs
    cand.open()
    if (pongFirst) {
      old.pong()
      cand.ready()
    } else {
      cand.ready()
      old.pong()
    }
    await advance(WAKE_PROBE_MS * 3)
    const kept = pongFirst ? old : cand
    const lost = pongFirst ? cand : old
    expect(kept.closeCalls).toBe(0)
    expect(lost.closeCalls).toBe(1)
    expect(sockets).toHaveLength(2)
    expect(messageTexts(kept)).toEqual(['in flight']) // once
    expect(lost.of('message')).toHaveLength(pongFirst ? 0 : 1) // the old one had it from before; the new one has none
    expect(client.store.getState().connection).toBe('online')
  })
})

describe('a short absence does not churn sockets', () => {
  it('hidden for less than RESUME_RACE_AFTER_MS: one probe, no second socket', async () => {
    await sleepThenShow(RESUME_RACE_AFTER_MS - 1)
    expect(pings()).toBe(1)
    expect(sockets).toHaveLength(1)
    sockets[0]?.pong()
    await advance(WAKE_PROBE_MS * 3)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.closeCalls).toBe(0)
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
      await advance(WAKE_PROBE_MS * 3)
      expect(sockets).toHaveLength(2) // nothing dials again
      expect(client.store.getState().connection).toBe('offline')
    },
  )
})

describe('nothing is left behind', () => {
  it('close() with a candidate in flight closes it and leaves no timer', async () => {
    await raced(RESUME_RACE_AFTER_MS * 2)
    const cand = sockets[1] as FakeWs
    client.close()
    expect(cand.closeCalls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
