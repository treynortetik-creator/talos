// The real bridge's half of "the relay went back in time": it keeps the highest event number across a restart, names it in the
// hello, and hears `went_back` once (the relay's half: apps/relay/test/auth/relay-put-back.test.ts).
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { generateBridgeKey, type WentBackT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { realClock } from '../src/clock.ts'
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
let heard: WentBackT[]
beforeEach(() => {
  FakeSocket.made = []
  kept = new Map()
  heard = []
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
async function dial(
  seqMemo: RelaySeqMemo,
  onRelayWentBack: (w: WentBackT) => unknown = (w) => void heard.push(w),
  onReady = () => {},
) {
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
  await client?.stop()
  const n = FakeSocket.made.length
  const key = await generateBridgeKey()
  client = new RelayClient({
    relayUrl: RELAY,
    loadKeys: async () => [{ privateKey: key.privateKey, publicKeyB64: key.publicKeyB64, keyId: key.keyId }],
    client: { name: 'test', version: '0' },
    agentConfigRev: () => 0,
    clock: realClock,
    log,
    seqMemo,
    events: { onReady, onRelayWentBack, onFrame() {}, onBadFrame() {}, onDisconnect() {}, onSuperseded() {} },
  })
  client.start()
  await waitFor(() => FakeSocket.made.length > n)
  const ws = FakeSocket.made[n] as FakeSocket
  ws.deliver('challenge', { nonce: 'n'.repeat(43), server_time: 1_700_000_000, relay_host: '127.0.0.1:1', protocol: 1 })
  await waitFor(() => ws.hello() !== undefined)
  return { ws, hello: ws.hello() }
}
const ready = (ws: FakeSocket, server_seq: number, went_back?: WentBackT) =>
  ws.deliver('ready', {
    session_id: 'sess_test',
    policy: { max_frame_bytes: 65536, ping_ms: 60_000 },
    server_seq,
    presence: { bridge_online: true, last_seen: null, queue_depth: 0 },
    ...(went_back ? { went_back } : {}),
  })

test('the highest number from ready, ack, pong and stored frames is named in the next start’s hello, and never goes down', async () => {
  const first = await dial(memo())
  expect(first.hello?.seen_seq).toBeUndefined() // nothing seen yet
  ready(first.ws, 4)
  await waitFor(() => memo().load() === 4)
  first.ws.deliver('ack', { ref: '01JZZZZZZZZZZZZZZZZZZZZZZY', seq: 7 })
  await waitFor(() => memo().load() === 7)
  first.ws.deliver('pong', { nonce: 'x', server_seq: 9 })
  await waitFor(() => memo().load() === 9)
  first.ws.deliver('ack', { ref: '01JZZZZZZZZZZZZZZZZZZZZZZX', seq: 8 })
  const second = await dial(memo())
  expect(second.hello?.seen_seq).toBe(9)
  ready(second.ws, 2) // an older relay, put back, that does not read the number
  await waitFor(() => client?.connected === true)
  expect(memo().load()).toBe(9)
})

test('went_back is heard once, however many readies carry it, and not by a Mac that had seen nothing', async () => {
  const fresh = await dial(memo())
  ready(fresh.ws, 100, went)
  await waitFor(() => memo().load() === 100)
  expect(heard).toEqual([])

  kept.clear()
  memo().note(6)
  ready((await dial(memo())).ws, 100, went)
  await waitFor(() => heard.length === 1)
  expect(heard).toEqual([went])
  ready((await dial(memo())).ws, 104, went)
  await waitFor(() => memo().load() === 104)
  expect(heard).toHaveLength(1)
})

const went = { from_seq: 1, to_seq: 100 }
const fails: Record<string, () => unknown> = {
  throws: () => {
    throw new Error('not sent')
  },
  rejects: async () => {
    await Promise.resolve()
    throw new Error('not sent')
  },
}
// What the relay may send on the same socket after the handler failed. Each names a number above the news.
const between: Record<string, (ws: FakeSocket) => void> = {
  nothing: () => {},
  pong: (ws) => ws.deliver('pong', { nonce: 'x', server_seq: 105 }),
  ack: (ws) => ws.deliver('ack', { ref: '01JZZZZZZZZZZZZZZZZZZZZZZY', seq: 105 }),
  'a stored frame': (ws) =>
    ws.deliver('ping', { nonce: 'x', relay: { seq: 105, received_at: new Date().toISOString() } }),
}
for (const [how, fail] of Object.entries(fails))
  for (const [what, send] of Object.entries(between))
    test(`went_back is told again, once, after a handler that ${how}, with ${what} in between`, async () => {
      memo().note(6)
      let tries = 0
      const bad = await dial(memo(), () => {
        tries++
        return fail()
      })
      ready(bad.ws, 100, went)
      await waitFor(() => tries === 1)
      send(bad.ws)
      // the number stays the true one all along: a relay put back a second time is told from it
      if (what !== 'nothing') await waitFor(() => memo().load() === 105)
      const second = await dial(memo())
      expect(second.hello?.seen_seq).toBe(what === 'nothing' ? 100 : 105)
      ready(second.ws, 105, went)
      await waitFor(() => heard.length === 1)
      expect(heard).toEqual([went])
      await waitFor(() => memo().due() === undefined)
      ready((await dial(memo())).ws, 106, went)
      await waitFor(() => memo().load() === 106)
      expect(heard).toHaveLength(1)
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
