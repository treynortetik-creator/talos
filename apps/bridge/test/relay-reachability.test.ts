// Ported from t3code apps/server/src/cloud/ConnectReachability.test.ts, commit e783df705, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import { afterEach, describe, expect, jest, setDefaultTimeout, test } from 'bun:test'
import { closeMoved, FEATURES_MAX_V1, generateBridgeKey, newUlid, verifyChallenge } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import type { KeyMaterial } from '../src/keys.ts'
import { nullLogger } from '../src/log.ts'
import { parseMacProxy, proxyFor, withMacCertificates } from '../src/mac-network.ts'
import { listMark, NewCertificates } from '../src/new-certificates.ts'
import { type DialEnd, HANDSHAKE_TIMEOUT_MS, RelayClient } from '../src/relay-client.ts'
import { relayFeaturesMemo } from '../src/relay-features-memo.ts'
import { type EndpointProbe, RelayReachability } from '../src/relay-reachability.ts'
import { waitFor } from './helpers.ts'
import { testTempDir } from './temp-dirs.ts'

setDefaultTimeout(t(30_000))

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const up: EndpointProbe = { kind: 'answered', talos: true }

test("the Mac's proxy is used where the Mac would use it, and only its own certificates are added", async () => {
  const set = '  HTTPSEnable : 1\n  HTTPSPort : 8080\n  HTTPSProxy : proxy.example.com\n'
  const except = '  ExceptionsList : <array> {\n    0 : *.corp.example\n  }\n'
  const deeper = '  __SCOPED__ : <dictionary> {\n    en0 : <dictionary> {\n      HTTPSProxy : other\n    }\n  }\n'
  const via = (url: string, env = {}, text = `<dictionary> {\n${except}${set}${deeper}}`) =>
    proxyFor(url, env, async () => parseMacProxy(text))
  expect(await via('wss://relay.example/bridge')).toBe('http://proxy.example.com:8080')
  for (const u of ['wss://relay.corp.example', 'https://localhost:8443']) expect(await via(u)).toBeUndefined()
  expect(await via('wss://relay.example', { HTTPS_PROXY: 'http://own:1' })).toBe('http://own:1')
  expect(await via('wss://relay.example', {}, set.replace(': 1', ': 0'))).toBeUndefined()
  expect(withMacCertificates(['a'], ['a\n'])).toBeUndefined()
  expect(withMacCertificates(['a'], ['company'])).toEqual(['a', 'company'])
})

test('a new certificate restarts the bridge only when nothing is being worked on, and once for each changed list', async () => {
  let now = 0
  let quiet = false
  let list = ['a']
  let restarts = 0
  const kept = new Map<string, string>()
  const certificates = new NewCertificates({
    now: () => now,
    blocked: () => true,
    quiet: () => quiet,
    ours: () => ['a'],
    store: { kvGet: (k) => kept.get(k), kvSet: (k, v) => kept.set(k, v) },
    restart: () => restarts++,
    current: async () => listMark(list),
  })
  const after = async (now_: string[], idle: boolean) => {
    list = now_
    quiet = idle
    now += 60_000
    await certificates.look()
    return restarts
  }
  expect(await after(['a'], true)).toBe(0)
  expect(await after(['b', 'a'], false)).toBe(0) // in the middle of a turn
  expect(await after(['b', 'a'], true)).toBe(1)
  expect(await after(['a', 'b'], true)).toBe(1) // this list was tried
  expect(await after(['a', 'c'], true)).toBe(2)
})

/** The real client and the real answer-keeper, wired as the bridge wires them, on a socket the test plays the server for. */
describe('what the client tells it', () => {
  class FakeSocket {
    static readonly OPEN = 1
    static readonly CLOSED = 3
    static made: FakeSocket[] = []
    readyState = FakeSocket.OPEN
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: ((ev: { code: number; reason?: string }) => void) | null = null
    onopen: (() => void) | null = null
    constructor(
      readonly url: string,
      readonly options?: { proxy?: string },
    ) {
      FakeSocket.made.push(this)
    }
    hello?: { sig: string; client: { features: string[] } }
    send(text: string) {
      this.hello = JSON.parse(text)
    }
    async challenge() {
      this.say('challenge', challenge('old.example.com'))
      await waitFor(() => !!this.hello, 3000, 'signed hello')
      if (!this.hello) throw new Error('missing hello')
      return this.hello
    }
    close(code = 1000) {
      this.drop(code)
    }
    drop(code: number, reason = '') {
      this.readyState = FakeSocket.CLOSED
      queueMicrotask(() => this.onclose?.({ code, reason }))
    }
    say(type: string, fields: Record<string, unknown>) {
      this.onmessage?.({ data: JSON.stringify({ v: 1, type, id: newUlid(), ts: new Date().toISOString(), ...fields }) })
    }
  }
  const challenge = (relay_host: string) => ({
    nonce: 'n'.repeat(43),
    server_time: 1_700_000_000,
    relay_host,
    protocol: 1,
  })
  const ready = {
    session_id: 'sess_x',
    policy: { max_frame_bytes: 262144, ping_ms: 25000 },
    server_seq: 0,
    presence: { bridge_online: true, last_seen: null, queue_depth: 0 },
  }

  async function rig(features: string[] = [], proxy?: string, memoPath?: string) {
    const RealSocket = globalThis.WebSocket
    ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
    FakeSocket.made = []
    const key = await generateBridgeKey()
    const clock = fakeClock()
    const relayUrl = 'https://old.example.com'
    const ends: DialEnd[] = []
    const reach: RelayReachability = new RelayReachability(
      relayUrl,
      () => ({ client, status: undefined }),
      async () => up,
    )
    const keys = { load: async () => [key as KeyMaterial] }
    const client: RelayClient = new RelayClient({
      relayUrl,
      network: async () => (proxy ? { proxy } : {}),
      way: async () => false,
      loadKeys: () => keys.load(),
      features,
      ...(memoPath ? { featuresMemo: relayFeaturesMemo(memoPath, relayUrl, nullLogger) } : {}),
      client: { name: 'test', version: '0' },
      agentConfigRev: () => 0,
      clock,
      log: nullLogger,
      random: () => 0.5,
      events: reach.follow({
        onReady() {},
        onFrame() {},
        onBadFrame() {},
        onDisconnect: (end) => void ends.push(end),
        onSuperseded() {},
      }),
    })
    cleanups.push(async () => {
      await client.stop()
      ;(globalThis as { WebSocket: unknown }).WebSocket = RealSocket
    })
    client.start()
    const dial = async (n: number) => {
      await waitFor(() => FakeSocket.made.length === n, 3000, `dial ${n}`)
      return FakeSocket.made[n - 1] as FakeSocket
    }
    return { reach, client, clock, ends, dial, keys, key }
  }

  test('a dial that never opens switches between direct and the proxy', async () => {
    const h = await rig([], 'http://proxy.example.com:8080')
    for (const n of [1, 2]) {
      ;(await h.dial(n)).drop(1006)
      await waitFor(() => h.ends.length === n, 3000, `drop ${n}`)
      h.clock.advance(3000)
    }
    await h.dial(3)
    expect(FakeSocket.made.map((s) => s.options?.proxy)).toEqual([
      undefined,
      'http://proxy.example.com:8080',
      undefined,
    ])
  })

  test('a refused computer is dialled again by itself; one another copy replaced, on an old server, is not', async () => {
    const { reach, clock, dial } = await rig()
    ;(await dial(1)).drop(4401)
    await waitFor(() => reach.trouble?.cause === 'key_refused', 3000, 'the refusal')
    clock.advance(1000)
    const second = await dial(2)
    second.say('challenge', challenge('old.example.com'))
    second.say('ready', ready)
    second.drop(4409)
    await waitFor(() => reach.trouble?.cause === 'superseded', 3000, 'the takeover')
    clock.advance(60_000)
    await new Promise((r) => setTimeout(r, 50)) // a redial reads the keys first: it dials a few turns after the timer
    expect(FakeSocket.made.length).toBe(2)
  })

  test('never signs for a different host', async () => {
    const { dial, ends } = await rig()
    const socket = await dial(1)
    socket.say('challenge', challenge('other.example'))
    await waitFor(() => ends.length > 0, 3000, 'refusal')
    expect(ends[0]?.code).toBe(1008)
    expect(socket.hello).toBeUndefined()
  })

  test('only a refusal of our signed hello can report a move', async () => {
    const { dial, clock, ends, key } = await rig()
    const moved = closeMoved({ at: 0, name: 'New Mac' })
    ;(await dial(1)).drop(4401, moved)
    await waitFor(() => ends.length === 1, 3000, 'first refusal')
    expect(ends[0]?.moved).toBeUndefined()
    clock.advance(1000)
    const second = await dial(2)
    const hello = await second.challenge()
    expect(await verifyChallenge(key.publicKeyB64, challenge('old.example.com'), hello.sig)).toBe(true)
    second.drop(4401, moved)
    await waitFor(() => ends.length === 2, 3000, 'move')
    expect(ends[1]?.moved).toMatchObject({ name: 'New Mac', key_id: key.keyId })
  })

  test('a silent handshake is abandoned and a rolled-back relay gets a compatible hello', async () => {
    const features = Array.from({ length: 30 }, (_, i) => `feature${i}/1`)
    const { dial, clock, client } = await rig(features)
    const first = await dial(1)
    expect((await first.challenge()).client.features).toEqual(features)
    clock.advance(HANDSHAKE_TIMEOUT_MS + 1000)
    const second = await dial(2)
    expect((await second.challenge()).client.features).toEqual(features.slice(0, FEATURES_MAX_V1))
    second.say('ready', ready)
    expect(client.connected).toBe(true)
  })

  test('a refused wide hello is remembered on restart only for this relay', async () => {
    const path = `${testTempDir('features-')}/memo.json`
    const features = Array.from({ length: 30 }, (_, i) => `feature${i}/1`)
    const { dial, ends } = await rig(features, undefined, path)
    const socket = await dial(1)
    expect((await socket.challenge()).client.features).toEqual(features)
    socket.drop(4401)
    await waitFor(() => ends.length > 0, 3000, 'refused hello')
    expect(relayFeaturesMemo(path, 'https://old.example.com', nullLogger).load()).toEqual([])
    expect(relayFeaturesMemo(path, 'https://other.example.com', nullLogger).load()).toBeNull()
  })

  test('late close during key rotation cannot supersede the replacement connection', async () => {
    const { dial, client, keys, key, clock, ends } = await rig()
    const old = await dial(1)
    await old.challenge()
    old.say('ready', ready)
    old.close = () => {}
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    keys.load = async () => {
      await gate
      return [key]
    }
    jest.useFakeTimers()
    try {
      const restarting = client.restartNow()
      jest.advanceTimersByTime(1500)
      await restarting
    } finally {
      jest.useRealTimers()
    }
    old.drop(1000)
    await Promise.resolve()
    release()
    const current = await dial(2)
    await current.challenge()
    current.say('ready', ready)
    clock.advance(5000)
    expect(ends).toEqual([])
    expect(client.connected).toBe(true)
  })
})
