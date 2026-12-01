// Class 4 for the test relay: a fake must refuse what the real system refuses. The REAL hub (all modules wired by
// startRelay) and the kit's FakeRelay (over real sockets) get the same frame of every type, from an app socket that
// the Mac has pinned, from one it has not, and from the Mac, and each one's decision is written down:
// refused or not (and the code), acked, stored (stamped with a relay seq), passed on to the Mac, passed on to the
// other apps, kept for a Mac that reconnects after it said "delivered" (consumable), and whether a foreign device's
// signature was refused. The two must agree on every one of them.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createDeviceKey, DIRECTION_TYPES, FRAME_TYPES, signChallenge } from '@talos-app/protocol'
import { FakeRelay, mkFrame, NodeWebSocket, TEST_DEVICE_HEADER, TEST_UNPINNED_HEADER, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Replay, START_ISO, startReplay, uid } from '../replay/replay-harness.ts'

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

async function fakeRig(): Promise<Rig> {
  const relay = await new FakeRelay().start()
  const deviceId = (await createDeviceKey()).deviceId
  const open = async (
    path: string,
    headers: Record<string, string> = {},
  ): Promise<Peer & { ws: InstanceType<typeof NodeWebSocket> }> => {
    const ws = new NodeWebSocket(`${relay.wsBase}${path}`, { headers })
    const got: Frame[] = []
    ws.on('message', (d) => got.push(JSON.parse(d.toString())))
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res())
      ws.once('error', rej)
    })
    return {
      ws,
      got,
      async send(f) {
        ws.send(JSON.stringify(f))
        await pause(15)
      },
      async close() {
        ws.close()
        await pause(10)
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
  await settle()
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
    await settle()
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
  await settle()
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

  it('the probe covers the frames each direction lists', () => {
    for (const ty of DIRECTION_TYPES.app_to_relay.filter((x) => !SKIP.has(x) && !NEEDS_STATE.has(x)))
      expect(appTypes, ty).toContain(ty)
    for (const ty of DIRECTION_TYPES.bridge_to_relay.filter((x) => !SKIP.has(x) && !ASKER_ONLY.has(x)))
      expect(bridgeTypes, ty).toContain(ty)
  })
})
