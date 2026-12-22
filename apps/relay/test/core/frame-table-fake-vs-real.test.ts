// Class 4 for the test relay: a fake must refuse what the real system refuses. The REAL hub (all modules wired by
// startRelay) and the kit's FakeRelay (over real sockets) get the same frame of every type, from an app socket that
// the Mac has pinned, from one it has not, and from the Mac, and each one's decision is written down:
// refused or not (and the code), acked, stored (stamped with a relay seq), passed on to the Mac, passed on to the
// other apps, kept for a Mac that reconnects after it said "delivered" (consumable), and whether a foreign device's
// signature was refused. The two must agree on every one of them.
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ACCOUNT_SWITCH_FEATURE,
  ASK_TABS_FEATURE,
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_VIEW_FEATURE,
  CARD_CODE_FEATURE,
  createDeviceKey,
  DIRECTION_TYPES,
  FEATURES_MAX_V1,
  FRAME_TYPES,
  GENERIC_SELECT_FEATURE,
  READY_GATED_FEATURES,
  READY_WIDE_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  SESSION_TURN_THREAD_FEATURE,
  signChallenge,
  TURN_PUSH_FEATURE,
  USAGE_SPEND_FEATURE,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import {
  FakeApp,
  FakeBridge,
  type FakeBridgeOptions,
  FakeRelay,
  mkFrame,
  NodeWebSocket,
  sleep,
  TEST_DEVICE_HEADER,
  TEST_UNPINNED_HEADER,
  t,
} from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerRelayFeature, resetRelayFeatures } from '../../src/core/features.ts'
import { type Replay, START_ISO, startReplay, uid } from '../replay/replay-harness.ts'
import { startTestRelay, type TestRelay } from './harness.ts'

vi.setConfig({ testTimeout: t(600_000) })

type Frame = Record<string, unknown>
const fixture = (name: string): Frame =>
  JSON.parse(
    readFileSync(fileURLToPath(import.meta.resolve(`@talos-app/protocol/fixtures/frames/${name}.json`)), 'utf8'),
  )

/** The features the Mac says it has, so a frame is never refused for a feature the probe forgot. */
const FEATURES = [
  'schedules/1',
  'schedules/2',
  'heartbeat/1',
  'thread-sessions/1',
  'term-view/1',
  'term-type/1',
  'term-shell/1',
  'browser-view/1',
  'peer/1',
  'problems/1',
  'problems-install/1',
  'problems-own/1',
  'native_act/1',
  'attest/1',
]

type Peer = {
  got: Frame[]
  send(f: Frame): Promise<void>
  close(): Promise<void>
}
type Rig = {
  deviceId: string
  app(paired: boolean): Promise<Peer>
  bridge(): Promise<Peer>
  stop(): Promise<void>
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r))
}
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, t(ms)))

// ---- the real hub -------------------------------------------------------------------------------------------------

async function realRig(): Promise<Rig & { replay: Replay }> {
  const rp = await startReplay()
  // The real relay passes an ok device.pinned on only for a device it holds, so it holds the one the fixture names. Unknown
  // and revoked ones are late-pin-push.test.ts (the fake relay keeps no device list).
  rp.relay.runtime.store.db
    .prepare(
      'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 0, 0, ?)',
    )
    .run(fixture('device.pinned').device_id, 'phone', '{}', 'b', 0)
  let n = 0
  const mk = (
    name: string,
    a: { conn: { closed: unknown }; at: { onMessage(t: string): void; onClose(): void } },
  ): Peer => {
    const from = 0
    return {
      get got() {
        return rp.log.slice(from).flatMap((e) => (e.to === name && 'frame' in e ? [e.frame as Frame] : []))
      },
      async send(f) {
        rp.clock.advance(100)
        const sock = a as Parameters<Replay['appSend']>[0]
        await rp.appSend(sock, f)
        await settle()
      },
      async close() {
        a.at.onClose()
      },
    }
  }
  return {
    replay: rp,
    deviceId: rp.device.deviceId,
    async app(paired) {
      const a = rp.app(`app${++n}`, { pinned: paired })
      const p = mk(`app${n}`, a)
      await rp.hello(a)
      return p
    },
    async bridge() {
      const a = await rp.bridge(`bridge${++n}`, { features: FEATURES })
      return mk(`bridge${n}`, a)
    },
    stop: () => rp.stop(),
  }
}

// ---- the kit's fake relay -----------------------------------------------------------------------------------------

type ProbeSocket = InstanceType<typeof NodeWebSocket>

async function roundTrip(ws: ProbeSocket): Promise<void> {
  if (ws.readyState === ws.CLOSED) return
  const controller = new AbortController()
  const options = { signal: controller.signal }
  // Socket events arrive on a later turn. A close also settles a probe that the relay refused by closing.
  if (ws.readyState === ws.OPEN) ws.ping()
  try {
    await Promise.race([once(ws, 'pong', options), once(ws, 'close', options)])
  } finally {
    controller.abort()
  }
}

async function fakeRig(): Promise<Rig> {
  const relay = await new FakeRelay().start()
  const deviceId = (await createDeviceKey()).deviceId
  const sockets = new Set<ProbeSocket>()
  const open = async (path: string, headers: Record<string, string> = {}): Promise<Peer> => {
    const ws = new NodeWebSocket(`${relay.wsBase}${path}`, { headers })
    const got: Frame[] = []
    sockets.add(ws)
    ws.once('close', () => sockets.delete(ws))
    ws.on('message', (d) => got.push(JSON.parse(d.toString())))
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res())
      ws.once('error', rej)
    })
    return {
      got,
      async send(f) {
        ws.send(JSON.stringify(f))
        // Routing is synchronous once the fake has accepted hello. The sender's pong follows the
        // route, and each recipient's own pong follows any frames queued by that route.
        await roundTrip(ws)
        await Promise.all([...sockets].filter((peer) => peer !== ws).map(roundTrip))
      },
      async close() {
        if (ws.readyState === ws.CLOSED) return
        const closed = once(ws, 'close')
        ws.close()
        await closed
      },
    }
  }
  const waitFor = async (peer: Peer, type: string) => {
    for (let i = 0; i < 200 && !peer.got.some((f) => f.type === type); i++) await pause(5)
  }
  return {
    deviceId,
    async app(paired) {
      const p = await open('/ws', {
        [TEST_DEVICE_HEADER]: deviceId,
        ...(paired ? {} : { [TEST_UNPINNED_HEADER]: '1' }),
      })
      await p.send({
        ...mkFrame('hello'),
        role: 'app',
        device_id: deviceId,
        last_seq: 0,
        visible: true,
        client: { version: '0.0.0', standalone: true, platform: 'test' },
      })
      await waitFor(p, 'ready')
      return p
    },
    async bridge() {
      const p = await open('/bridge')
      await waitFor(p, 'challenge')
      const challenge = p.got.find((f) => f.type === 'challenge') as {
        nonce: string
        relay_host: string
        server_time: number
      }
      const sig = await signChallenge(relay.bridgeKey.privateKey, challenge)
      await p.send({
        ...mkFrame('hello'),
        role: 'bridge',
        key_id: relay.bridgeKey.keyId,
        sig,
        client: { name: 'probe', version: '0', features: FEATURES },
        agent_config_rev: 0,
      })
      await waitFor(p, 'ready')
      return p
    },
    async stop() {
      await relay.stop()
    },
  }
}

// ---- what each relay did with one frame -----------------------------------------------------------------------------

export type Decision = {
  /** The first error code the sender was told, or `closed` if its socket was closed. */
  refused: string | null
  acked: boolean
  stored: boolean
  toBridge: boolean
  toOtherApps: boolean
  /** The same frame sent again (same id): was it acked again, and did it reach the Mac again. */
  again: { acked: boolean; toBridge: boolean } | null
  /** The Mac said "delivered", dropped, came back: the relay sent the frame again. */
  consumable: boolean
}

const foreignDevice = (await createDeviceKey()).deviceId
const seqOf = (f: Frame) => (f.relay as { seq?: number } | undefined)?.seq

const ids = new Set<string>()
function fresh(type: string, extra: Frame = {}): Frame {
  const f = { ...fixture(type), id: uid(), ts: START_ISO, ...extra }
  ids.add(f.id as string)
  return f
}

type Cast = { rig: Rig; paired: Peer; unpaired: Peer; witness: Peer; mac: Peer }
const cast = async (rig: Rig): Promise<Cast> => ({
  rig,
  paired: await rig.app(true),
  unpaired: await rig.app(false),
  witness: await rig.app(true),
  mac: await twoStage(rig),
})

/** A Mac that has acked once with `consumed` is in two-stage mode: only then does a relay keep a consumable frame. */
async function twoStage(rig: Rig): Promise<Peer> {
  const mac = await rig.bridge()
  await mac.send({ ...mkFrame('ack'), ref: uid(), stage: 'consumed' })
  return mac
}

const SKIPPED: Decision = {
  refused: null,
  acked: false,
  stored: false,
  toBridge: false,
  toOtherApps: false,
  again: null,
  consumable: false,
}

async function appProbe(c: Cast, type: string, paired: boolean, device: 'own' | 'foreign'): Promise<Decision> {
  const sender = paired ? c.paired : c.unpaired
  if (device === 'own' && VIEW_BOUND.has(type)) return SKIPPED
  const f = fresh(type)
  if ('device_id' in f) f.device_id = device === 'own' ? c.rig.deviceId : foreignDevice
  else if (device === 'foreign') f.device_id = foreignDevice
  // a view is bound to the socket that opened it, so these need an open first
  if (type.startsWith('term.') && type !== 'term.open') {
    const open = fresh('term.open', { term_id: f.term_id, tier: 'shell', device_id: c.rig.deviceId })
    await sender.send(open)
  }
  const s0 = sender.got.length
  const w0 = c.witness.got.length
  const m0 = c.mac.got.length
  await sender.send(f)
  const mine = sender.got.slice(s0)
  const errs = mine.filter((x) => x.type === 'error')
  const ack = mine.find((x) => x.type === 'ack' && x.ref === f.id)
  const toMac = c.mac.got.slice(m0).filter((x) => x.type === type)
  const toApps = c.witness.got.slice(w0).filter((x) => x.type === type)
  let again: Decision['again'] = null
  if (device === 'own' && paired && !ONE_USE_IDS.has(type)) {
    const s1 = sender.got.length
    const m1 = c.mac.got.length
    await sender.send(f)
    again = {
      acked: sender.got.slice(s1).some((x) => x.type === 'ack' && x.ref === f.id),
      toBridge: c.mac.got.slice(m1).some((x) => x.type === type),
    }
  }
  let consumable = false
  if (toMac.length > 0) {
    await c.mac.send({ ...mkFrame('ack'), ref: f.id, stage: 'delivered' })
    await c.mac.close()
    c.mac = await twoStage(c.rig)
    consumable = c.mac.got.some((x) => x.id === f.id)
  }
  return {
    refused: errs.length > 0 ? String(errs[0]?.code) : null,
    acked: ack !== undefined,
    stored: [...toMac, ...toApps].some((x) => seqOf(x) !== undefined) || typeof ack?.seq === 'number',
    toBridge: toMac.length > 0,
    toOtherApps: toApps.length > 0,
    again,
    consumable,
  }
}

type BridgeDecision = {
  refused: string | null
  acked: boolean
  stored: boolean
  toPairedApp: boolean
  toUnpairedApp: boolean
}

async function bridgeProbe(c: Cast, type: string): Promise<BridgeDecision> {
  const f = fresh(type)
  const p0 = c.paired.got.length
  const u0 = c.unpaired.got.length
  const m0 = c.mac.got.length
  await c.mac.send(f)
  const mine = c.mac.got.slice(m0)
  const errs = mine.filter((x) => x.type === 'error')
  const ack = mine.find((x) => x.type === 'ack' && x.ref === f.id)
  const toPaired = c.paired.got.slice(p0).filter((x) => x.type === type)
  const toUnpaired = c.unpaired.got.slice(u0).filter((x) => x.type === type)
  return {
    refused: errs.length > 0 ? String(errs[0]?.code) : null,
    acked: ack !== undefined,
    stored: toPaired.some((x) => seqOf(x) !== undefined) || typeof ack?.seq === 'number',
    toPairedApp: toPaired.length > 0,
    toUnpairedApp: toUnpaired.length > 0,
  }
}

// Types a socket cannot be handed as a probe: the handshake and keep-alive frames, and the ones with no fixture.
const SKIP = new Set(['hello', 'ping', 'pong', 'error'])
const HAS_FIXTURE = (ty: string) => {
  try {
    fixture(ty)
    return true
  } catch {
    return false
  }
}
// inbox.update changes an inbox item the real relay has to hold already; the probe has none to give it.
// history.request is answered from the relay's own buffer when it can, and history.page goes only to the asker, so what a
// probe sees depends on what the relay holds, not on the frame's type.
const NEEDS_STATE = new Set(['inbox.update', 'history.request'])
const ASKER_ONLY = new Set(['history.page'])
// A view is bound to the socket the Mac has answered the open of, and a request or view id is good once at the real relay:
// these two facts are state, not the frame's type, so they are probed for the device check only.
const VIEW_BOUND = new Set([
  'term.ack',
  'term.resume',
  'term.close',
  'term.input',
  'term.resize',
  'browser.ack',
  'browser.close',
  'browser.input',
])
const ONE_USE_IDS = new Set(['app.request', 'term.open', 'browser.open'])
const types = (FRAME_TYPES as string[]).filter((ty) => !SKIP.has(ty) && HAS_FIXTURE(ty))
const bridgeTypes = types.filter((ty) => !ASKER_ONLY.has(ty))
const appTypes = types.filter((ty) => !NEEDS_STATE.has(ty))

let rigs: Rig[] = []
afterEach(async () => {
  for (const r of rigs) await r.stop()
  rigs = []
})

async function flushPeer(peer: Peer): Promise<void> {
  const nonce = uid()
  await peer.send(mkFrame('ping', { nonce }, START_ISO))
  await vi.waitFor(() => expect(peer.got).toContainEqual(expect.objectContaining({ type: 'pong', nonce })), {
    timeout: t(3000),
  })
}

describe.each([
  { name: 'real', start: realRig },
  { name: 'fake', start: fakeRig },
])('$name relay history pages', ({ start }) => {
  it('sends the requested page to the asking tab and drops a page no tab requested', async () => {
    const rig = await start()
    rigs.push(rig)
    const asker = await rig.app(true)
    const other = await rig.app(true)
    const mac = await rig.bridge()
    const requestId = uid()
    const request = mkFrame(
      'history.request',
      {
        request_id: requestId,
        thread_id: 'general',
        around_id: `m_${uid()}`,
        limit: 50,
      },
      START_ISO,
    )
    await asker.send(request)
    await vi.waitFor(() => expect(mac.got).toContainEqual(expect.objectContaining({ id: request.id })), {
      timeout: t(3000),
    })

    const page = fresh('history.page', { request_id: requestId })
    await mac.send(fresh('history.page', { request_id: uid() }))
    await mac.send(page)
    // The bridge's pong proves both pages were handled. Each app's pong is behind any queued pages for that socket.
    await flushPeer(mac)
    await Promise.all([flushPeer(asker), flushPeer(other)])
    const pages = (peer: Peer) => peer.got.filter((frame) => frame.type === 'history.page')
    expect(pages(asker)).toEqual([
      expect.objectContaining({ id: page.id, request_id: requestId, messages: page.messages }),
    ])
    expect(pages(other)).toEqual([])
  })
})

describe('the fake relay decides every frame the way the real relay does', () => {
  it('from the Mac: refused or not, acked, stored, and which apps are told', async () => {
    const real = await cast(await realRig())
    const fake = await cast(await fakeRig())
    rigs = [real.rig, fake.rig]
    const disagree: string[] = []
    for (const type of bridgeTypes) {
      const a = await bridgeProbe(real, type)
      const b = await bridgeProbe(fake, type)
      if (JSON.stringify(a) !== JSON.stringify(b))
        disagree.push(`bridge->relay ${type}: real ${JSON.stringify(a)} fake ${JSON.stringify(b)}`)
    }
    expect(disagree).toEqual([])
  })

  it('from an app the Mac has pinned: refused or not, acked, stored, passed on, kept until consumed, device checked', async () => {
    const real = await cast(await realRig())
    const fake = await cast(await fakeRig())
    rigs = [real.rig, fake.rig]
    const disagree: string[] = []
    for (const type of appTypes) {
      for (const device of ['own', 'foreign'] as const) {
        const a = await appProbe(real, type, true, device)
        const b = await appProbe(fake, type, true, device)
        if (JSON.stringify(a) !== JSON.stringify(b))
          disagree.push(`app(paired,${device})->relay ${type}: real ${JSON.stringify(a)} fake ${JSON.stringify(b)}`)
      }
    }
    expect(disagree).toEqual([])
  })

  it('from an app the Mac has not pinned yet: only the pairing frames get through', async () => {
    const real = await cast(await realRig())
    const fake = await cast(await fakeRig())
    rigs = [real.rig, fake.rig]
    const disagree: string[] = []
    for (const type of appTypes) {
      const a = await appProbe(real, type, false, 'own')
      const b = await appProbe(fake, type, false, 'own')
      if (JSON.stringify(a) !== JSON.stringify(b))
        disagree.push(`app(unpaired)->relay ${type}: real ${JSON.stringify(a)} fake ${JSON.stringify(b)}`)
    }
    expect(disagree).toEqual([])
  })

  it('waits for the fake relay reply when the old probe delay expires before socket I/O', async () => {
    const rig = await fakeRig()
    rigs = [rig]
    const app = await rig.app(true)
    const frame = fresh('term.resize', { device_id: foreignDevice })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let refused: Promise<unknown>
    try {
      refused = app.send(frame).then(() => app.got.find((f) => f.type === 'error' && f.ref === frame.id)?.code)
      // Advance only timers. The response is still queued on the socket.
      vi.advanceTimersByTime(t(15))
    } finally {
      vi.useRealTimers()
    }
    expect(await refused).toBe('unauthorized')
  })

  it('the probe covers the frames each direction lists', () => {
    for (const ty of DIRECTION_TYPES.app_to_relay.filter((x) => !SKIP.has(x) && !NEEDS_STATE.has(x)))
      expect(appTypes, ty).toContain(ty)
    for (const ty of DIRECTION_TYPES.bridge_to_relay.filter((x) => !SKIP.has(x) && !ASKER_ONLY.has(x)))
      expect(bridgeTypes, ty).toContain(ty)
  })
})

// ---- ready.features: the same relay list and the same hello through the real hub and FakeRelay ----------------------

describe('ready.features, fake vs real', () => {
  let real: TestRelay | null = null
  let fake: FakeRelay | null = null
  afterEach(async () => {
    await real?.stop()
    await fake?.stop()
    real = fake = null
  })

  const GATES = [
    TURN_PUSH_FEATURE,
    ASK_TABS_FEATURE,
    GENERIC_SELECT_FEATURE,
    ACCOUNT_SWITCH_FEATURE,
    USAGE_SPEND_FEATURE,
    SESSION_TURN_THREAD_FEATURE,
    SESSION_THREAD_COMMANDS_FEATURE,
    BROWSER_VIEW_FEATURE,
    BROWSER_CLICK_MODS_FEATURE,
    CARD_CODE_FEATURE,
  ]
  const OLD_BRIDGE = ['schedules/1']
  const BRIDGES = [
    OLD_BRIDGE,
    [...OLD_BRIDGE, READY_WIDE_FEATURE],
    [...OLD_BRIDGE, ...GATES],
    [...OLD_BRIDGE, READY_WIDE_FEATURE, ...GATES],
  ]
  const APPS = [[], [WIDE_FEATURES_FEATURE]]

  it('a bridge and an app get the same list from both, with a feature registered early, past 20 and past the gates', async () => {
    resetRelayFeatures()
    registerRelayFeature('early/1')
    for (let i = 0; i < 30; i++) registerRelayFeature(`late${i}/1`)
    real = await startTestRelay()
    // the relay's whole own list, as a marker bridge with no gate sees it
    const whole = await bridgeReady(real.wsBase, real.bridgeKey, [...OLD_BRIDGE, READY_WIDE_FEATURE])
    expect(whole.length).toBeGreaterThan(FEATURES_MAX_V1)
    // a fake names a gated extra only when its list has it: this one plays the real relay, which has them all
    const all = [...whole, ...READY_GATED_FEATURES]
    fake = await new FakeRelay({ relayFeatures: all, appFeatures: all }).start()
    for (const hello of BRIDGES) {
      expect(await bridgeReady(fake.wsBase, fake.bridgeKey, hello), `bridge ${hello.join(',')}`).toEqual(
        await bridgeReady(real.wsBase, real.bridgeKey, hello),
      )
      await sleep(50) // the relay frees the bridge slot
    }
    const bridge = await new FakeBridge({ relayWs: real.wsBase, key: real.bridgeKey, features: OLD_BRIDGE }).connect()
    await bridge.expectFrame('ready', () => true, { direction: 'in' })
    const fakeBridge = await new FakeBridge({
      relayWs: fake.wsBase,
      key: fake.bridgeKey,
      features: OLD_BRIDGE,
    }).connect()
    await fakeBridge.expectFrame('ready', () => true, { direction: 'in' })
    for (const hello of APPS) {
      const r = (await new FakeApp({ relayWs: real.wsBase, headers: real.appHeaders, features: hello }).connect())
        .features
      const f = (await new FakeApp({ relayWs: fake.wsBase, features: hello }).connect()).features
      expect(f, `app ${hello.join(',')}`).toEqual(r)
    }
    await bridge.close()
    await fakeBridge.close()
  })

  it('a fake whose list leaves the gated extras out plays an older relay: it does not name them, whatever the hello lists', async () => {
    fake = await new FakeRelay({ relayFeatures: ['schedules/1'], appFeatures: ['schedules/1'] }).start()
    const got = await bridgeReady(fake.wsBase, fake.bridgeKey, [...OLD_BRIDGE, READY_WIDE_FEATURE, ...GATES])
    expect(got).toEqual(['schedules/1'])
    const app = await new FakeApp({ relayWs: fake.wsBase, features: [WIDE_FEATURES_FEATURE] }).connect()
    expect(app.features).toEqual(['schedules/1'])
  })
})

async function bridgeReady(wsBase: string, key: FakeBridgeOptions['key'], features: string[]): Promise<string[]> {
  const b = await new FakeBridge({ relayWs: wsBase, key, features }).connect()
  const ready = (await b.expectFrame('ready', () => true, { direction: 'in' })) as unknown as { features: string[] }
  await b.close()
  return ready.features
}
