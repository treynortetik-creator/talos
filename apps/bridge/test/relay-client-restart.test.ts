// A relay that stops for a deploy closes with 1012 ("Service Restart"): the bridge redials on a short fixed delay for 30 s,
// without growing the backoff. Every other code keeps the backoff. RelayClient is real; the socket and the clock are fake.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { generateBridgeKey, WS_CLOSE } from '@talos-app/protocol'
import type { Clock } from '../src/clock.ts'
import type { Logger } from '../src/log.ts'
import { backoffMs, RelayClient } from '../src/relay-client.ts'

class FakeSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static made: FakeSocket[] = []
  readyState = FakeSocket.OPEN
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.made.push(this)
  }
  send() {}
  close() {}
  /** The relay ends this socket with `code` (before any ready). */
  end(code: number) {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.({ code })
  }
}

type Fire = { fn: () => void; ms: number; at: number }
let nowMs = 0
let timers: Fire[] = []
const clock: Clock = {
  now: () => nowMs,
  setTimeout: (fn, ms) => {
    const t = { fn, ms, at: nowMs + ms }
    timers.push(t)
    return t
  },
  clearTimeout: (h) => {
    timers = timers.filter((t) => t !== h)
  },
}
let infos: Array<{ msg: string; f: Record<string, unknown> | undefined }> = []
let warns: string[] = []
const log = {
  debug() {},
  info: (msg: string, f?: Record<string, unknown>) => infos.push({ msg, f }),
  warn: (msg: string) => warns.push(msg),
  error() {},
} as unknown as Logger

const RealSocket = globalThis.WebSocket
const clients: RelayClient[] = []
beforeEach(() => {
  FakeSocket.made = []
  timers = []
  infos = []
  warns = []
  nowMs = 1_000_000
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
})
afterEach(async () => {
  ;(globalThis as { WebSocket: unknown }).WebSocket = RealSocket
  for (const c of clients.splice(0)) await c.stop()
})

const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!ok()) throw new Error(`timed out: ${what}`)
}

async function start(features: string[] = []) {
  const key = await generateBridgeKey()
  const client = new RelayClient({
    relayUrl: 'http://127.0.0.1:1',
    loadKeys: async () => [{ privateKey: key.privateKey, publicKeyB64: key.publicKeyB64, keyId: key.keyId }],
    client: { name: 'test', version: '0' },
    features: () => features,
    agentConfigRev: () => 0,
    clock,
    log,
    random: () => 0.5,
    events: { onReady() {}, onFrame() {}, onBadFrame() {}, onDisconnect() {}, onSuperseded() {} },
  })
  clients.push(client)
  client.start()
  await until(() => FakeSocket.made.length === 1, 'first dial')
  return client
}

/** The link was up (the relay had answered with ready) when it ended: the restart window opens only then. Set directly,
 * because the signed challenge-hello-ready exchange is not what these tests are about (relay-client-features.test.ts does it). */
const wasUp = (c: RelayClient) => {
  ;(c as unknown as { authed: boolean }).authed = true
}

const scheduled = () =>
  infos.filter((i) => i.msg === 'reconnect scheduled').map((i) => i.f as { in_ms: number; attempt: number })
/** Runs the pending reconnect timer (the one `reconnect scheduled` set) and waits for the next dial. */
async function redial(n: number) {
  const t = timers.at(-1)
  if (!t) throw new Error('no timer')
  timers = timers.filter((x) => x !== t)
  nowMs = Math.max(nowMs, t.at)
  t.fn()
  await until(() => FakeSocket.made.length === n, `dial ${n}`)
}

test('inside 30 s every retry stays short and attempt does not grow; after 30 s the normal backoff resumes', async () => {
  wasUp(await start())
  FakeSocket.made[0]?.end(WS_CLOSE.RESTARTING)
  for (let i = 1; i <= 3; i++) {
    await redial(i + 1)
    FakeSocket.made[i]?.end(1006)
  }
  expect(scheduled().map((s) => s.attempt)).toEqual([0, 0, 0, 0])
  expect(scheduled().every((s) => s.in_ms <= 750)).toBe(true)
  nowMs += 31_000
  await redial(5)
  FakeSocket.made[4]?.end(1006)
  const last = scheduled().at(-1)
  expect(last?.in_ms).toBe(backoffMs(0, () => 0.5))
  expect(last?.attempt).toBe(1)
})

test('close 1006 keeps the backoff', async () => {
  await start()
  FakeSocket.made[0]?.end(1006)
  await redial(2)
  FakeSocket.made[1]?.end(1006)
  expect(scheduled().map((s) => s.in_ms)).toEqual([backoffMs(0, () => 0.5), backoffMs(1, () => 0.5)])
  expect(scheduled().map((s) => s.attempt)).toEqual([1, 2])
})
