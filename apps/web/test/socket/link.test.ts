// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteOpen } from '../../src/features/threads/liveReply.ts'
import { reloadHolds, resetReloadHolds } from '../../src/lib/reloadHold.ts'
import { RESUME_RACE_GRACE_MS, WAKE_PROBE_MS } from '../../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

// All link tests use the real client on the same fake clock and sockets. Start each one during the dial.
describe('socket link', () => {
  const win = new EventTarget()
  const LIMIT = 21_321 // over the probe's wait, under a ping interval
  const PING_MS = 25_000 // the ready fixture's policy.ping_ms
  let sockets: FakeWs[]
  let client: SocketClient

  beforeEach(async () => {
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', new EventTarget())
    sockets = resetFakeSockets()
    resetReloadHolds()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 1000, maxMs: 30_000, random: () => 0.5 },
      isOnline: () => true,
      isVisible: () => true,
      now: () => Date.now(),
      handshakeGiveUpMs: LIMIT,
      fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
    })
    await client.ensureDevice()
    await client.start({ pinned: true }) // dials: sockets[0] is connecting
  })
  afterEach(() => {
    client.close()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const last = () => sockets.at(-1) as FakeWs
  const wait = () => (client.meta.getState().retryAt ?? 0) - Date.now()
  const advance = (ms: number) => vi.advanceTimersByTime(ms)
  const status = () => client.store.getState().connection

  it.each([4401, 4403])(
    'a socket already CLOSING at the limit is left to its %i, which still stops the session',
    (code) => {
      const s = last()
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
    advance(LIMIT)
    expect(sockets[0]?.of('message')).toHaveLength(0)
    expect(next.of('message')).toHaveLength(1)
    expect(reloadHolds.getState().holds).toBe(0) // the holds were released with the dropped socket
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

  describe('socket phone probe', () => {
    beforeEach(() => last().up())
    /** Time passes on the clock without a timer firing: a phone that slept, or a quiet spell, as far as the pong's age goes. */
    const quietFor = (ms: number) => vi.setSystemTime(Date.now() + ms)

    it('a dead link found by the owner send is replaced, and the message goes out again on the new socket', async () => {
      quietFor(PING_MS + 1000)
      const first = last()
      await client.sendMessage({ threadId: 'general', text: 'still there?' })
      await vi.waitFor(() => expect(first.of('message')).toHaveLength(1))
      advance(WAKE_PROBE_MS) // no pong
      expect(first.closeCalls).toBe(1)
      expect(sockets).toHaveLength(2)
      last().up()
      await vi.waitFor(() => expect(last().of('message')).toHaveLength(1))
    })

    it('a second connection that takes over is told what was opened or left since its hello', async () => {
      const leave = noteOpen('general')
      win.dispatchEvent(new Event('online'))
      advance(RESUME_RACE_GRACE_MS) // no pong: a second one is dialled
      last().open()
      expect(last().of('hello')[0]?.open).toEqual(['general'])
      leave()
      await Promise.resolve()
      last().ready()
      const updates = last().of('visibility')
      expect(updates.map((f) => f.open)).toEqual([[]])
    })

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

  /** A link that comes up, stays `upMs`, then drops; returns the wait the client chose. Then lets that wait pass (the next dial). */
  function flap(upMs: number): number {
    last().up()
    vi.advanceTimersByTime(upMs)
    last().fail(1006)
    const w = wait()
    vi.advanceTimersByTime(w)
    return w
  }

  it('a server that drops 10 s after ready keeps growing the wait, up to the cap', () => {
    const waits = [0, 1, 2, 3, 4, 5, 6].map(() => flap(10_000))
    // the first redial after an established link is lost is the quick one (187.5 ms at the middle of the jitter)
    expect(waits).toEqual([187.5, 2000, 4000, 8000, 16_000, 30_000, 30_000])
  })
})
