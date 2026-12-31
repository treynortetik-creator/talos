import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { generateBridgeKey } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { createLogger } from '../src/log.ts'
import { RelayClient } from '../src/relay-client.ts'
import { type RelaySeqMemo, relaySeqMemo } from '../src/relay-seq-memo.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(50_000))
const RELAY = 'http://127.0.0.1:1'
const log = createLogger(null, 'error', () => {})

class FakeSocket {
  static made: FakeSocket[] = []
  static readonly OPEN = 1
  static readonly CLOSED = 3
  readyState = 1
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  constructor() {
    FakeSocket.made.push(this)
  }
  send(text: string) {
    this.sent.push(text)
  }
  close(code = 1000) {
    this.readyState = 3
    queueMicrotask(() => this.onclose?.({ code }))
  }
  deliver(type: string, body: Record<string, unknown>) {
    const id = '01JZZZZZZZZZZZZZZZZZZZZZZZ'
    this.onmessage?.({ data: JSON.stringify({ v: 1, type, id, ts: new Date().toISOString(), ...body }) })
  }
  hello() {
    return this.sent.map((x) => JSON.parse(x)).find((f) => f.type === 'hello') as { seen_seq?: number } | undefined
  }
}

const RealSocket = globalThis.WebSocket
let h: Harness | undefined
let client: RelayClient | undefined
let kept: Map<string, string>
beforeEach(() => {
  FakeSocket.made = []
  kept = new Map()
})
afterEach(async () => {
  await client?.stop()
  client = undefined
  globalThis.WebSocket = RealSocket
  await h?.stop()
  h = undefined
})

const kv = { kvGet: (k: string) => kept.get(k), kvSet: (k: string, v: string) => void kept.set(k, v) }
const memo = (relay = RELAY) => relaySeqMemo(kv, relay, log)

/** One bridge start against a scripted relay: dials, gets a challenge, and its hello is returned. */
async function dial(seqMemo: RelaySeqMemo) {
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
  await client?.stop()
  const n = FakeSocket.made.length
  const key = await generateBridgeKey()
  const clock = fakeClock()
  client = new RelayClient({
    relayUrl: RELAY,
    loadKeys: async () => [{ privateKey: key.privateKey, publicKeyB64: key.publicKeyB64, keyId: key.keyId }],
    client: { name: 'test', version: '0' },
    agentConfigRev: () => 0,
    clock,
    log,
    seqMemo,
    events: { onReady() {}, onFrame() {}, onBadFrame() {}, onDisconnect() {}, onSuperseded() {} },
  })
  client.start()
  await waitFor(() => FakeSocket.made.length > n)
  const ws = FakeSocket.made[n] as FakeSocket
  ws.deliver('challenge', { nonce: 'n'.repeat(43), server_time: 1_700_000_000, relay_host: '127.0.0.1:1', protocol: 1 })
  await waitFor(() => ws.hello() !== undefined)
  return { ws, clock, hello: ws.hello() }
}
const ready = (ws: FakeSocket, server_seq: number) =>
  ws.deliver('ready', {
    session_id: 'sess_test',
    policy: { max_frame_bytes: 65536, ping_ms: 60_000 },
    server_seq,
    presence: { bridge_online: true, last_seen: null, queue_depth: 0 },
  })

test('the highest number from ready, ack, ping and pong is named in the next start’s hello, and never goes down', async () => {
  const first = await dial(memo())
  expect(first.hello?.seen_seq).toBeUndefined() // nothing seen yet
  ready(first.ws, 4)
  await waitFor(() => memo().load() === 4)
  first.ws.deliver('ack', { ref: '01JZZZZZZZZZZZZZZZZZZZZZZY', seq: 7 })
  await waitFor(() => memo().load() === 7)
  first.ws.deliver('pong', { nonce: 'x', server_seq: 9 })
  await waitFor(() => memo().load() === 9)
  first.ws.deliver('ack', { ref: '01JZZZZZZZZZZZZZZZZZZZZZZX', seq: 8 })
  for (let i = 0; i < 12; i++) {
    first.clock.advance(5000)
    first.ws.deliver('ping', { nonce: String(i), server_seq: 10 })
  }
  expect(first.ws.sent.map((x) => JSON.parse(x).type)).toEqual(['hello', ...Array(12).fill('pong')])
  first.clock.advance(13_000)
  expect(client?.connected).toBe(false)
  const second = await dial(memo())
  expect(second.hello?.seen_seq).toBe(10)
  ready(second.ws, 2) // an older relay, put back, that does not read the number
  await waitFor(() => client?.connected === true)
  expect(memo().load()).toBe(10)
})

test('a number kept from another relay, or damaged, is not named', () => {
  memo().note(6)
  expect(memo('http://127.0.0.1:2').load()).toBe(0)
  for (const bad of ['{', 'null', `{"relay":"${RELAY}","seq":-1}`, `{"relay":"${RELAY}","seq":1e300}`]) {
    for (const k of kept.keys()) kept.set(k, bad)
    expect(memo().load()).toBe(0)
  }
})

test('the live bridge keeps the number of the replies the relay stored, and gives a relay that began anew its config', async () => {
  h = await startHarness()
  const x = h
  await x.bridge.callTool('reply', { thread_id: 'general', text: 'hello' })
  const ack = await x.relay.expectFrame('ack', (f) => (f.seq ?? 0) > 0, { direction: 'to_bridge' })
  await waitFor(() => relaySeqMemo(x.bridge.ctx.store, x.relay.httpUrl, log).load() >= (ack.seq as number))
  x.relay.wentBack = { from_seq: 0, to_seq: 1e6 }
  const since = x.relay.frames.length
  x.relay.dropBridge()
  await x.relay.expectFrame('config.sync', () => true, { direction: 'from_bridge', since, timeoutMs: 10_000 })
})
