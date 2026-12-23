// Ported from t3code apps/server/src/cloud/ConnectReachability.test.ts, commit e783df705, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (the classification table; on bun:test). The probe runs against real sockets on this machine.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import net from 'node:net'
import { generateBridgeKey, newUlid } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { describeBridge } from '../src/cli-main.ts'
import type { KeyMaterial } from '../src/keys.ts'
import { nullLogger } from '../src/log.ts'
import { type DialEnd, RelayClient } from '../src/relay-client.ts'
import {
  classifyReachability,
  type EndpointProbe,
  probeEndpoint,
  RelayReachability,
} from '../src/relay-reachability.ts'
import { type BridgeStatusFile, readStatusFile } from '../src/status-file.ts'
import { HARNESS_START_MS, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const up: EndpointProbe = { kind: 'answered', talos: true }
const table = [
  [{ closeCode: 1006, endpoint: { kind: 'network_unreachable' } }, 'no_network'],
  [{ closeCode: 1006, endpoint: { kind: 'dns_failed' } }, 'dns_failed'],
  [{ closeCode: 1006, endpoint: { kind: 'refused' } }, 'refused'],
  [{ closeCode: 1006, endpoint: { kind: 'tls_failed' } }, 'tls_failed'],
  [{ closeCode: 1006, endpoint: { kind: 'timeout' } }, 'timeout'],
  [{ closeCode: 1006, endpoint: { kind: 'network_error' } }, 'timeout'],
  [{ closeCode: 1006, endpoint: { kind: 'answered', talos: false } }, 'unexpected_response'],
  [{ closeCode: 1006, handshakeTimedOut: true, endpoint: up }, 'handshake_timeout'],
  [{ closeCode: 4408, endpoint: up }, 'handshake_timeout'],
  [{ closeCode: 1006, endpoint: up }, 'connection_dropped'],
  [{ closeCode: 4401, endpoint: null }, 'key_refused'],
  [{ closeCode: 4409, endpoint: null }, 'superseded'],
  // the bridge hung up itself: whatever code the close then carries, it is no word from the server
  [{ closeCode: 1008, refused: 'other_address', endpoint: null }, 'other_address'],
  [{ closeCode: 1006, refused: 'other_address', handshakeTimedOut: true, endpoint: up }, 'other_address'],
  [{ closeCode: 4400, refused: 'unreadable', endpoint: null }, 'unreadable_answer'],
  // the same bare code from the server, or a proxy, says no such thing
  [{ closeCode: 1008, endpoint: up }, 'connection_dropped'],
] as const

describe('classifyReachability', () => {
  test.each(table)('maps %o to %s', (facts, cause) => {
    expect(classifyReachability({ handshakeTimedOut: false, ...facts }).cause).toBe(cause)
  })
})

describe('probeEndpoint', () => {
  const serve = (answer: () => Response) => {
    const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: answer })
    cleanups.push(() => s.stop(true))
    return `http://127.0.0.1:${s.port}`
  }

  test('a stopped server, one that cuts the call, a plain server behind a secure address, an unknown name', async () => {
    const cut = net.createServer((s) => s.destroy())
    await new Promise<void>((r) => cut.listen(0, '127.0.0.1', r))
    const port = (cut.address() as net.AddressInfo).port
    expect(await probeEndpoint(`http://127.0.0.1:${port}`)).toEqual({ kind: 'network_error' })
    await new Promise((r) => cut.close(r))
    expect(await probeEndpoint(`http://127.0.0.1:${port}`)).toEqual({ kind: 'refused' })
    expect(await probeEndpoint(serve(() => new Response('x')).replace('http:', 'https:'))).toEqual({
      kind: 'tls_failed',
    })
    expect(await probeEndpoint('http://relay.invalid', undefined, () => true)).toEqual({ kind: 'dns_failed' })
    // the same failed look-up with no network at all is not a naming problem
    expect(await probeEndpoint('http://relay.invalid', undefined, () => false)).toEqual({ kind: 'network_unreachable' })
  })
})

describe('RelayReachability', () => {
  test('an answer that comes after the connection is back is dropped, and an old one does not outlive its outage', async () => {
    let connected = false
    let writes = 0
    let answer: (p: EndpointProbe) => void = () => {}
    const r = new RelayReachability(
      'http://127.0.0.1:1',
      () => ({ client: { connected }, status: { poke: () => void writes++ } }),
      () => new Promise((resolve) => (answer = resolve)),
    )
    const first = r.dropped({ code: 1006, authed: false })
    answer({ kind: 'refused' })
    await first
    expect(r.trouble?.cause).toBe('refused')
    expect(writes).toBe(1)

    const second = r.dropped({ code: 1006, authed: false })
    connected = true
    answer({ kind: 'dns_failed' })
    await second
    expect(r.trouble).toBeNull()
    expect(writes).toBe(1)

    connected = false
    void r.dropped({ code: 1006, authed: true }) // still being looked into
    expect(r.trouble).toBeNull()
  })
})

/** The real client and the real answer-keeper, wired as the bridge wires them, on a socket the test plays the server for. */
describe('what the client tells it', () => {
  class FakeSocket {
    static readonly OPEN = 1
    static readonly CLOSED = 3
    static made: FakeSocket[] = []
    readyState = FakeSocket.OPEN
    /** The server never answers the close, so `onclose` never comes. */
    silent = false
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: ((ev: { code: number }) => void) | null = null
    constructor(readonly url: string) {
      FakeSocket.made.push(this)
    }
    send() {}
    close(code = 1000) {
      if (this.silent) return
      this.drop(code)
    }
    drop(code: number) {
      this.readyState = FakeSocket.CLOSED
      queueMicrotask(() => this.onclose?.({ code }))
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

  async function rig(loadKeys?: () => Promise<KeyMaterial[]>) {
    const RealSocket = globalThis.WebSocket
    ;(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket
    FakeSocket.made = []
    const key = await generateBridgeKey()
    const clock = fakeClock()
    const relayUrl = 'https://old.example.com'
    const ends: DialEnd[] = []
    let probes = 0
    const reach: RelayReachability = new RelayReachability(
      relayUrl,
      () => ({ client, status: undefined }),
      async () => {
        probes++
        return up
      },
    )
    const keys = { load: loadKeys ?? (async () => [key as KeyMaterial]) }
    const client: RelayClient = new RelayClient({
      relayUrl,
      loadKeys: () => keys.load(),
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
      for (const s of FakeSocket.made) s.silent = false
      await client.stop()
      ;(globalThis as { WebSocket: unknown }).WebSocket = RealSocket
    })
    client.start()
    const dial = async (n: number) => {
      await waitFor(() => FakeSocket.made.length === n, 3000, `dial ${n}`)
      return FakeSocket.made[n - 1] as FakeSocket
    }
    return { reach, client, clock, ends, dial, keys, probes: () => probes }
  }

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
    expect(FakeSocket.made.length).toBe(2)
  })
})

describe('status.json and talos-app doctor say why', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })
  const relay = (home: string) => readStatusFile(`${home}/status.json`)?.relay

  test(
    'a refused key and a takeover are named; nothing is said while connected',
    async () => {
      h = await startHarness({ bridge: { random: () => 0.9 } })
      const home = h.home
      await waitFor(() => relay(home)?.connected === true, 3000, 'connected')
      expect(relay(home)?.trouble).toBeNull()
      h.relay.kickBridge(4401)
      await waitFor(() => relay(home)?.trouble?.cause === 'key_refused', 3000, 'the refused key')
      await waitFor(() => relay(home)?.connected === true, 8000, 'connected again')
      expect(relay(home)?.trouble).toBeNull()
      h.relay.kickBridge(4409)
      await waitFor(() => relay(home)?.trouble?.cause === 'superseded', 3000, 'the takeover')
      const status = readStatusFile(`${home}/status.json`) as BridgeStatusFile
      expect(status.mode).toBe('superseded')
      const row = describeBridge({ state: 'superseded', status, ageMs: 0 })
      expect(row.text).toContain('replaced by another bridge')
      expect(row.text).toEndWith(`. ${status.relay.trouble?.fix}`)
      // a bridge from before this field: the row stands without a fix
      const old = { ...status, relay: { ...status.relay, trouble: null } }
      expect(describeBridge({ state: 'superseded', status: old, ageMs: 0 }).text).toEndWith('receives app messages')
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a server that is gone is named, and the doctor row gives the reason and the fix',
    async () => {
      h = await startHarness({ bridge: { random: () => 0 } })
      const home = h.home
      await waitFor(() => relay(home)?.connected === true, 3000, 'connected')
      await h.relay.stop()
      await waitFor(() => relay(home)?.trouble?.cause === 'refused', 10_000, 'the stopped server')
      const status = readStatusFile(`${home}/status.json`) as BridgeStatusFile
      const row = describeBridge({ state: 'live', status, relayConnected: false, ageMs: 0 })
      expect(row.level).toBe('warn')
      expect(row.text).toContain(`${status.relay.trouble?.reason} ${status.relay.trouble?.fix}`)
    },
    HARNESS_START_MS + t(40_000),
  )
})
