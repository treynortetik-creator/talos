// The Mac's half of the Nyx sign-in hop, as far as it goes today: it can list nyx-read/1, send `nyx.connect`, and hands a
// relay `nyx.callback` to one hook (and to nothing else: the code never reaches the general frame handler or a log).
import { afterEach, describe, expect, test } from 'bun:test'
import { generateBridgeKey, NYX_READ_FEATURE, NyxConnectFrame, newUlid } from '@talos-app/protocol'
import { realClock } from '../src/clock.ts'
import { bridgeFeatures } from '../src/handshake.ts'
import type { KeyMaterial } from '../src/keys.ts'
import { createLogger } from '../src/log.ts'
import { nyxConnectFrame } from '../src/nyx-signin.ts'
import { RelayClient } from '../src/relay-client.ts'

const STATE = 'S'.repeat(43)
const CODE = 'code-secret-qq91'
const ISS = 'https://nyx.example.com'

class FakeSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static made: FakeSocket[] = []
  readyState = FakeSocket.OPEN
  sent: Array<Record<string, unknown>> = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.made.push(this)
  }
  send(text: string) {
    this.sent.push(JSON.parse(text))
  }
  close(code = 1000) {
    if (this.readyState === FakeSocket.CLOSED) return
    this.readyState = FakeSocket.CLOSED
    queueMicrotask(() => this.onclose?.({ code }))
  }
  deliver(type: string, fields: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, type, id: newUlid(), ts: new Date().toISOString(), ...fields }) })
  }
}
const RealSocket = globalThis.WebSocket
const clients: RelayClient[] = []
afterEach(async () => {
  ;(globalThis as { WebSocket: unknown }).WebSocket = RealSocket
  FakeSocket.made = []
  for (const c of clients.splice(0)) await c.stop()
})
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
  if (!ok()) throw new Error(`timed out: ${what}`)
}

async function connected(setup: (c: RelayClient) => void) {
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
  const k = await generateBridgeKey()
  const key: KeyMaterial = { privateKey: k.privateKey, publicKeyB64: k.publicKeyB64, keyId: k.keyId }
  const general: Array<Record<string, unknown>> = []
  const lines: string[] = []
  const bad: Array<{ raw: unknown; message: string }> = []
  const client = new RelayClient({
    relayUrl: 'http://127.0.0.1:1',
    loadKeys: async () => [key],
    client: { name: 'test', version: '0' },
    features: () => [],
    agentConfigRev: () => 0,
    clock: realClock,
    log: createLogger(null, 'debug', (l: string) => lines.push(l)),
    random: () => 0,
    events: {
      onReady() {},
      onFrame: (raw) => general.push(raw as Record<string, unknown>),
      onBadFrame: (raw, message) => bad.push({ raw, message }),
      onDisconnect() {},
      onSuperseded() {},
    },
  })
  setup(client)
  clients.push(client)
  client.start()
  await until(() => FakeSocket.made.length > 0, 'socket')
  const ws = FakeSocket.made[0] as FakeSocket
  ws.deliver('challenge', { nonce: 'n'.repeat(43), server_time: 1_700_000_000, relay_host: '127.0.0.1:1', protocol: 1 })
  await until(() => ws.sent.some((f) => f.type === 'hello'), 'hello')
  ws.deliver('ready', {
    session_id: 'sess_test',
    policy: { max_frame_bytes: 65536, ping_ms: 60_000 },
    server_seq: 0,
    presence: { bridge_online: true, last_seen: null, queue_depth: 0 },
    features: [],
  })
  await until(() => client.connected, 'ready')
  return { client, ws, general, lines, bad }
}

describe('nyx sign-in on the Mac', () => {
  test('lists nyx-read/1 only when asked to', () => {
    expect(bridgeFeatures({ nyxRead: { available: true } })).toContain(NYX_READ_FEATURE)
    expect(bridgeFeatures({})).not.toContain(NYX_READ_FEATURE)
  })

  test('builds a nyx.connect the protocol accepts', () => {
    const f = nyxConnectFrame(1_000_000, { state: STATE, consumer: 'memory', client_id: 'c1', issuer: ISS })
    expect(NyxConnectFrame.safeParse(f).success).toBe(true)
  })

  test('hands a relay nyx.callback to the hook and to nothing else', async () => {
    const got: unknown[] = []
    const { ws, general, lines } = await connected((c) => {
      c.onNyxCallback = (cb) => got.push(cb)
    })
    ws.deliver('nyx.callback', { state: STATE, code: CODE, iss: ISS })
    await until(() => got.length === 1, 'hook')
    expect(got[0]).toEqual({ state: STATE, code: CODE, iss: ISS })
    expect(general.some((f) => f.type === 'nyx.callback')).toBe(false)
    expect(lines.join('')).not.toContain(CODE)
  })

  test('drops a callback when no sign-in is waiting for it, without logging the code', async () => {
    const { ws, general, lines } = await connected(() => {})
    ws.deliver('nyx.callback', { state: STATE, code: CODE, iss: ISS })
    await new Promise((r) => setTimeout(r, 40))
    expect(general.some((f) => f.type === 'nyx.callback')).toBe(false)
    expect(lines.join('')).not.toContain(CODE)
  })

  test('drops a callback that fails the strict parse: no hook, no bad-frame report, no log of its text', async () => {
    const got: unknown[] = []
    const { ws, bad, lines } = await connected((c) => {
      c.onNyxCallback = (cb) => got.push(cb)
    })
    ws.deliver('nyx.callback', { state: 'short', code: CODE, iss: ISS })
    ws.deliver('nyx.callback', { state: STATE, code: CODE, iss: ISS, extra: 1 })
    await new Promise((r) => setTimeout(r, 40))
    expect(got).toEqual([])
    expect(bad).toEqual([])
    expect(lines.join('')).not.toContain(CODE)
  })

  test('still reports another frame that fails to parse', async () => {
    const { ws, bad } = await connected(() => {})
    ws.deliver('message', { nothing: true })
    await until(() => bad.length === 1, 'bad frame')
  })
})
