// @vitest-environment node
// 0.19: the reconnect backoff starts over only after a connection has stayed up for STABLE_MS (the bridge's own rule,
// apps/bridge/src/relay-client.ts), not at the relay's `ready`. A relay that says `ready` and then hangs up must not be
// redialled every second for ever. Timers are vitest's fake ones: time only moves when a test advances it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { STABLE_MS } from '../src/lib/socket-constants.ts'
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

  it('a link that stays up STABLE_MS starts the backoff over', () => {
    expect([flap(5000), flap(5000), flap(5000)]).toEqual([187.5, 2000, 4000])
    last().up()
    vi.advanceTimersByTime(STABLE_MS)
    last().fail(1006)
    expect(wait()).toBe(187.5)
  })
})

describe('explicit dials', () => {
  it('coming to the front with no socket dials at once and keeps the grown step', () => {
    flap(1000)
    flap(1000)
    last().fail(1006)
    const before = sockets.length
    ;(g.document as EventTarget).dispatchEvent(new Event('visibilitychange'))
    expect(sockets).toHaveLength(before + 1)
    last().fail(1006)
    expect(wait()).toBeGreaterThan(2000)
  })
})

describe('a blip, and a person tapping Retry', () => {
  it('the first redial after an established link is lost comes within 250 ms', () => {
    last().up()
    vi.advanceTimersByTime(10_000)
    last().fail(1006)
    expect(wait()).toBeGreaterThanOrEqual(125)
    expect(wait()).toBeLessThanOrEqual(250)
  })
})
