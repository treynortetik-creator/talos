// The Mac's link to the relay: who may hold it, what waits, what is sent once.

import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  BRIDGE_STANDBY_FEATURE,
  CATCHUP_SNAPSHOT_FEATURE,
  composePermissionCard,
  FEATURES_MAX,
  FEATURES_MAX_V1,
  generateBridgeKey,
  HealthStatus,
  newId,
  newUlid,
  READY_WIDE_FEATURE,
  signChallenge,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { buildCard, FakeBridge, fakeClock, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { FrameBudget, HelloGuard, RateLimiter } from '../../src/auth/limits.ts'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { registerRelayFeature } from '../../src/core/features.ts'
import { HISTORY_SCAN_CAP } from '../../src/core/hub-history.ts'
import { DEAD_MS } from '../../src/core/hub-types.ts'
import type { Logger } from '../../src/services.ts'
import { restoreSnapshot } from '../../src/snapshot.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, bridgeFetch, kit, silentBridge } from './helpers.ts'

describe('bridge refused', () => {
  // D40: a Mac whose key the relay refuses used to look the same as a Mac that is asleep. The REAL relay (real auth, real hub,
  // real sockets): a refused hello closes 4401 and /api/status says so while the bridge is offline; a good hello clears it;
  // the field never shows while the bridge is online; and an older web client's strict status parser still accepts it.
  vi.setConfig({ testTimeout: t(40_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  async function status(rr: RealRelay) {
    const o = await rr.owner()
    const res = await fetch(`${rr.httpBase}/api/status`, {
      headers: { Cookie: o.cookie, Origin: 'https://relay.example.com' },
    })
    expect(res.status).toBe(200)
    return (await res.json()) as { bridge: { online: boolean; auth_refused_at?: string | null } }
  }

  describe('D40 a refused bridge key shows in status', () => {
    it('closes 4401, reports auth_refused_at while offline, and a good hello clears it', async () => {
      r = await startRealRelay()
      expect((await status(r)).bridge.auth_refused_at).toBeUndefined()

      const bad = new FakeBridge({ relayWs: r.wsBase, key: await generateBridgeKey() })
      expect(await bad.connectExpectingRefusal()).toBe(4401)
      const refused = await status(r)
      expect(refused.bridge.online).toBe(false)
      expect(typeof refused.bridge.auth_refused_at).toBe('string')
      expect(Number.isNaN(Date.parse(refused.bridge.auth_refused_at as string))).toBe(false)
      // the strict parser an older client uses still takes it (no new enum value, one optional field)
      expect(HealthStatus.safeParse(refused).success).toBe(true)

      const good = await r.bridge().connect()
      expect((await status(r)).bridge.auth_refused_at).toBeUndefined()
      await good.close()
      // offline again, no refusal since: no stale refusal
      await new Promise((res) => setTimeout(res, t(100)))
      const after = await status(r)
      expect(after.bridge.online).toBe(false)
      expect(after.bridge.auth_refused_at).toBeUndefined()
    })
  })
})

describe('two bridges', () => {
  // Two bridges with one key. The real relay (real auth, real hub, real sockets): the second hello replaces the first and the
  // relay says so in its log; a bridge that asks to stand by never replaces the one that is connected; presence tells the app
  // "superseded" while the older bridge has not come back, and clears it once a hello finds the slot empty.
  vi.setConfig({ testTimeout: t(40_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  const WAIT_MS = 10_000
  type WarnLog = { warn(obj: object, msg: string): void }
  const hubLog = (rr: RealRelay) => (rr.runtime.hub as unknown as { d: { log: WarnLog } }).d.log
  const standbyBridge = (rr: RealRelay) => new FakeBridge({ relayWs: rr.wsBase, key: rr.bridgeKey, standby: true })

  async function status(rr: RealRelay) {
    const o = await rr.owner()
    const res = await fetch(`${rr.httpBase}/api/status`, {
      headers: { Cookie: o.cookie, Origin: 'https://relay.example.com' },
    })
    expect(res.status).toBe(200)
    return HealthStatus.parse(await res.json())
  }

  const twoBridgesWarnings = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls.filter((c) => /two bridges are connected/i.test(String(c[1])))

  /** Two live bridges: the first is replaced, then asks back in as a standby and is turned away. */
  async function twoLiveBridges(rr: RealRelay) {
    const first = await rr.bridge().connect()
    const second = await rr.bridge().connect()
    await waitFor(() => first.closeCode === 4409, WAIT_MS, 'the first bridge to be closed 4409')
    expect(await standbyBridge(rr).connectExpectingRefusal()).toBe(4409)
    return { first, second }
  }

  describe('two bridges with one key', () => {
    it('the relay warns once and tells the app when a replaced bridge is still alive', async () => {
      r = await startRealRelay()
      const warn = vi.spyOn(hubLog(r), 'warn')
      const app = r.app(await r.owner())
      await app.connect()
      const { second } = await twoLiveBridges(r)
      await app.expectFrame('presence', (f) => f.bridge_online === true && f.superseded === true)
      expect(r.runtime.hub.presence()).toMatchObject({ bridge_online: true, superseded: true })
      expect(await standbyBridge(r).connectExpectingRefusal()).toBe(4409) // it keeps asking: no second warning
      expect(twoBridgesWarnings(warn)).toHaveLength(1)
      expect(second.connected).toBe(true)
      await app.close()
    })

    it('tells a bridge it may stand by, and a standby hello never replaces the bridge that is connected', async () => {
      r = await startRealRelay()
      const holder = await r.bridge().connect()
      expect(
        holder.rec.frames.some((f) => f.frame.type === 'ready' && f.frame.features?.includes(BRIDGE_STANDBY_FEATURE)),
      ).toBe(true)
      for (let i = 0; i < 3; i++) expect(await standbyBridge(r).connectExpectingRefusal()).toBe(4409)
      expect(holder.connected).toBe(true)
      expect(holder.closeCode).toBeNull()
      expect(r.runtime.hub.bridgeOnline()).toBe(true)
    })

    it('a standby hello that is not signed with the key is refused as any other hello is', async () => {
      r = await startRealRelay()
      await r.bridge().connect()
      const stranger = new FakeBridge({ relayWs: r.wsBase, key: await generateBridgeKey(), standby: true })
      expect(await stranger.connectExpectingRefusal()).toBe(4401)
      expect(r.runtime.hub.presence().superseded).toBeUndefined()
    })

    it('shows "superseded" while the older bridge is away, and a standby hello takes the empty slot', async () => {
      r = await startRealRelay()
      const { second } = await twoLiveBridges(r)
      await second.close()
      await waitFor(() => !r?.runtime.hub.bridgeOnline(), WAIT_MS, 'the relay to see the second bridge go')
      expect(r.runtime.hub.presence()).toMatchObject({ bridge_online: false, superseded: true })
      expect((await status(r)).bridge).toMatchObject({ online: false, superseded: true })

      const back = await standbyBridge(r).connect() // the slot is empty: an ordinary hello
      expect(back.connected).toBe(true)
      expect(r.runtime.hub.presence().superseded).toBeUndefined()
      expect((await status(r)).bridge.superseded).toBeUndefined()
    })
  })
})

describe('ping rate', () => {
  // The ping rate each socket gets. A phone keeps the radio asleep with a 25 s ping (it checks the link at once when the app opens,
  // the network changes or the owner sends). A 5 s ping goes only to a desktop page whose hello lists keepalive-late/1 (it forgives a
  // timer a hidden tab runs late); an older page, and every bridge, get 25 s. The relay reads the platform the page names in its
  // hello (ios, android, desktop) and its features, and advertises that rate in `ready` and pings at it.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('the relay pings each socket at its own rate', () => {
    it('in 100 s a desktop app that lists the feature gets a ping every 5 s, a phone every 25 s, and the bridge every 5 s (its ping tick)', async () => {
      const c = fakeClock(new Date().toISOString())
      relay = await startTestRelay({ clock: c })
      const k = kit(relay)
      const desktop = await k.connectedApp({ platform: 'desktop', features: ['keepalive-late/1'] })
      const phone = await k.connectedApp({ platform: 'ios' })
      const bridge = await k.bridge().connect()
      await advance(c, 100_000, 5_000)
      await waitFor(() => desktop.rec.of('ping', 'in').length >= 20, t(5000), 'the desktop pings')
      expect(desktop.rec.of('ping', 'in')).toHaveLength(20)
      expect(phone.rec.of('ping', 'in')).toHaveLength(4)
      expect(bridge.rec.of('ping', 'in')).toHaveLength(20)
    })

    it('a phone or a Mac that goes silent is still closed at DEAD_MS, on the relay clock, not later for being pinged rarely', async () => {
      const c = fakeClock(new Date().toISOString())
      relay = await startTestRelay({ clock: c })
      const k = kit(relay)
      const phone = await k.connectedApp({ platform: 'ios' })
      const mac = await silentBridge(relay, relay.bridgeKey)
      for (const ws of [phone.ws, mac.ws]) ws?.removeAllListeners('message') // nothing answers any more
      await advance(c, DEAD_MS - 10_000, 5_000)
      expect(phone.connected).toBe(true)
      await advance(c, 20_000, 5_000)
      await waitFor(() => !phone.connected, t(3000), 'a silent phone dropped')
      await waitFor(() => !relay?.runtime.hub.bridgeOnline(), t(3000), 'a silent Mac is shown as away')
    })
  })
})

describe('review', () => {
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('limits before bridge authentication', () => {
    // On the relay's own clock, never a 10 s real wait (that flaked under load): the deadline is armed when the challenge
    // goes out, nothing closes 1 ms before it, and the close at the deadline is 4408.
    it('a bridge that never answers the challenge is closed 4408 after 10 s', async () => {
      const clock = fakeClock()
      relay = await startTestRelay({ clock })
      const ws = new WebSocket(`${relay.wsBase}/bridge`)
      let closed: number | undefined
      const close = new Promise<number>((resolve) =>
        ws.on('close', (c) => {
          closed = c
          resolve(c)
        }),
      )
      await new Promise<void>((resolve) =>
        ws.on('message', (d) => JSON.parse(d.toString()).type === 'challenge' && resolve()),
      )
      // The timer runs inside advance(), so a close it sends is on the wire before this ping: a pong means still open.
      const roundTrip = () =>
        Promise.race([
          close.then((c) => `closed ${c}`),
          new Promise<string>((resolve) => {
            ws.once('pong', () => resolve('open'))
            ws.ping()
          }),
        ])
      clock.advance(10_000 - 1)
      expect(await roundTrip()).toBe('open')
      expect(closed).toBeUndefined()
      clock.advance(1)
      expect(await roundTrip()).toBe('closed 4408')
    })
  })
})

describe('shutdown hang', () => {
  // BUGHUNT (packaging / SIGTERM): one WebSocket that has not finished its handshake (a /bridge socket that never sends
  // `hello`, or an /ws socket before its app `hello`) keeps `stop()` (the SIGTERM handler in src/index.ts) from ever
  // resolving. hub.stop() clears the 10 s handshake timers and only closes sockets it already registered as authed
  // (this.bridge / authed apps), wss.close() does not close existing clients (ws 8), and http.closeAllConnections() does not
  // see upgraded sockets. Reproduced against the production image too: `docker stop -t 45` with one idle /bridge socket
  // open took 45 s and exited 137 (SIGKILL), so a redeploy waits for the platform's kill and WAL checkpoint/close never run.
  // Suggested fix: in stop(), terminate every client in `wss.clients` (or track pending sockets in the hub) before
  // awaiting http.close.
  vi.setConfig({ testTimeout: t(20_000) })
  let relay: TestRelay | null = null
  let ws: WebSocket | null = null
  afterEach(async () => {
    ws?.terminate()
    ws = null
    await relay?.stop().catch(() => {})
    relay = null
  })

  async function stopWithin(r: TestRelay, ms: number): Promise<'stopped' | 'hung'> {
    return Promise.race([
      r.relay.stop().then(() => 'stopped' as const),
      new Promise<'hung'>((res) => setTimeout(() => res('hung'), ms)),
    ])
  }

  it('stop() finishes promptly with a pre-auth /bridge socket open', async () => {
    relay = await startTestRelay()
    ws = new WebSocket(`${relay.wsBase}/bridge`)
    await new Promise<void>((res) => ws?.once('message', () => res())) // the challenge; we never answer it
    expect(await stopWithin(relay, 3000)).toBe('stopped')
  })

  it('stop() finishes promptly when an authed app socket stops answering (half-open phone)', async () => {
    relay = await startTestRelay()
    ws = new WebSocket(`${relay.wsBase}/ws`, { headers: relay.appHeaders })
    await new Promise<void>((res, rej) => {
      ws?.once('open', () => res())
      ws?.once('error', rej)
    })
    const ready = new Promise<void>((res) => ws?.once('message', () => res()))
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'hello',
        id: '01JBF3V7Q8K2M4N6P8R0S2T4V6',
        ts: new Date().toISOString(),
        role: 'app',
        device_id: 'd_aaaaaaaaaaaaaaaaaaaa',
        last_seq: 0,
        visible: true,
        client: { version: '0.0.0', standalone: false, platform: 'test' },
      }),
    )
    await ready
    // The phone drops off the network: its TCP stays open but it never answers the close handshake.
    ;(ws as unknown as { _socket: { pause(): void } })._socket.pause()
    expect(await stopWithin(relay, 3000)).toBe('stopped')
  })
})

describe('data key mismatch', () => {
  // BUGHUNT (packaging / env at boot): a redeploy with a DIFFERENT but well-formed DATA_KEY (a typo, a regenerated key,
  // the wrong password-manager entry) is not detected at boot. .env.example and docs/SETUP.md promise "the relay refuses to
  // start if a required value is missing or malformed and says which one" / "It names the variable".
  // Observed: with a stored config the relay crash-loops on an opaque "Unsupported state or unable to authenticate data"
  // (no variable named); with only events stored it boots, /healthz says ok (so the deploy goes green), and every read of
  // stored data throws later. Suggested fix: store an encrypted canary in core_state at first boot and check it in
  // createRelayServices, throwing "DATA_KEY does not match the key this volume was created with".
  const otherKey = () => randomBytes(32).toString('base64')
  let open: TestRelay | null = null
  afterEach(async () => {
    await open?.stop()
    open = null
  })

  async function bootError(dir: string): Promise<string | null> {
    try {
      open = await startTestRelay({ dir, env: { DATA_KEY: otherKey() } })
      return null
    } catch (e) {
      return (e as Error).message
    }
  }

  describe('restart with a different DATA_KEY', () => {
    it('refuses to boot and names DATA_KEY when a config is stored', async () => {
      const a = await startTestRelay()
      a.runtime.store.setConfig({ ...DEFAULT_AGENT_CONFIG, rev: 3 })
      await a.stopKeepData()
      const err = await bootError(a.dir)
      expect(err).not.toBeNull()
      expect(err).toMatch(/DATA_KEY/) // today: "Unsupported state or unable to authenticate data"
    })

    it('refuses to boot when only buffered events are stored (today it boots and /healthz says ok)', async () => {
      const a = await startTestRelay()
      a.runtime.store.appendEvent({
        frame: { v: 1, type: 'presence', id: newUlid(), ts: new Date().toISOString() },
        audience: 'app',
        threadId: 'general',
      })
      await a.stopKeepData()
      const err = await bootError(a.dir)
      expect(err, 'relay booted with a DATA_KEY that cannot read its own volume').toMatch(/DATA_KEY/)
    })
  })
})

describe('bridge resend dedupe', () => {
  // The Mac keeps an unacked reply or card in its outbox for a month or more and resends it with the same frame id. The
  // relay has to know that id however late it comes, or the owner gets the message and its push a second time (#1596).
  vi.setConfig({ testTimeout: t(30_000) })
  const DAY = 86_400_000
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('a bridge frame resent long after the relay took it', () => {
    it('a reply resent over the socket 9 days later is acked and not shown or stored again', async () => {
      const c = fakeClock(new Date().toISOString())
      relay = await startTestRelay({ clock: c })
      const k = kit(relay)
      const a = await k.connectedApp()
      const bridge = await k.bridge().connect()
      const sent = bridge.reply('general', 'only once please')
      await a.expectFrame('reply', (f) => f.message.text === 'only once please')
      await bridge.close()

      c.set(c.now() + 9 * DAY)
      relay.runtime.hub.sweep()
      const again = await k.bridge().connect()
      again.send(sent) // what flushOutbox does on ready
      await again.expectFrame('ack', (f) => f.ref === sent.id)

      const shown = a.rec.of('reply', 'in').filter((f) => f.message.text === 'only once please').length
      const stored = relay.runtime.store.db
        .prepare("select count(*) n from core_events where type = 'reply'")
        .get() as {
        n: number
      }
      expect({ shown, stored: stored.n }).toEqual({ shown: 1, stored: 0 })
    })

    const message = (at: number) => ({
      ...mkFrame('reply'),
      message: {
        id: `m_${newUlid()}`,
        thread_id: 'general',
        author: 'agent',
        kind: 'text',
        text: 'deploy finished',
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: new Date(at).toISOString(),
      },
    })

    for (const [name, make] of [
      ['reply', message],
      [
        'card.create',
        (at: number) => mkFrame('card.create', { card: buildCard({ thread_id: 'general' }, new Date(at)) }),
      ],
    ] as const) {
      it(`a ${name} posted again 40 days later keeps its first seq and sends no second push`, async () => {
        const c = fakeClock(new Date().toISOString())
        relay = await startTestRelay({ clock: c })
        relay.runtime.store.putSub({ endpoint: 'https://push.example.com/send/x', keys: { p256dh: 'a', auth: 'b' } })
        const frame = make(c.now())
        const post = async () => {
          const res = await bridgeFetch(relay!, 'POST', '/bridge/post', JSON.stringify(frame), {
            'content-type': 'application/json',
          })
          return (await res.json()) as { ack: { seq: number } }
        }
        const first = await post()
        await vi.waitFor(() => expect(relay!.transport.sent.length).toBeGreaterThan(0))

        c.jump(40 * DAY)
        relay.runtime.hub.sweep()
        const pushes = relay.transport.sent.length
        const second = await post()
        await sleep(t(200)) // a second push would be sent after the answer

        expect(second.ack.seq).toBe(first.ack.seq)
        expect(relay.transport.sent.length).toBe(pushes)
      })
    }
  })
})

describe('offline queue', () => {
  // Owner messages sent while no bridge is connected wait in the relay's outbox and are all replayed, in order, once each, on
  // the next authed hello, including after the bridge process restarted. Presence (the stored last-seen time) moves on a hello
  // and on a close. The real hub, a fake clock.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const WAIT_MS = 10_000
  const ids = (b: { received: Array<Record<string, unknown>> }) =>
    b.received.filter((f) => f.type === 'message').map((f) => String(f.id))

  async function world() {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c })
    const app = await kit(relay).connectedApp({ visible: false })
    const send = async (n: number, from = 1) => {
      const out: string[] = []
      for (let i = from; i < from + n; i++) {
        const m = await app.sendMessage('general', `queued ${i}`)
        await app.expectFrame('ack', (f) => f.ref === m.id)
        out.push(m.id)
      }
      return out
    }
    return { c, r: relay, app, send }
  }

  describe('owner messages while no bridge is connected', () => {
    it('wait in the outbox, and all arrive in order, once each, on the next hello', async () => {
      const { r, send } = await world()
      const sent = await send(5)
      expect(r.runtime.store.outboxDepth()).toBe(5)
      expect(r.runtime.hub.presence()).toMatchObject({ bridge_online: false, queue_depth: 5 })

      const b = await silentBridge(r, r.bridgeKey)
      await b.sync() // the replay follows `ready` on the same socket, so it is all here before the pong
      expect(ids(b)).toEqual(sent)
    })

    it('after the bridge process restarts: only what it never consumed comes back, with what arrived meanwhile, in order', async () => {
      const { r, send } = await world()
      const first = await send(5)
      const b1 = await silentBridge(r, r.bridgeKey)
      await b1.sync()
      expect(ids(b1)).toEqual(first)
      b1.ack(first[0] as string, 'consumed') // the agent took two before the process died
      b1.ack(first[1] as string, 'consumed')
      b1.ack(first[2] as string, 'delivered') // this one reached the process but was never pushed into the agent
      await b1.sync()
      b1.ws.terminate() // the process dies: no close handshake
      await waitFor(() => !r.runtime.hub.bridgeOnline(), WAIT_MS, 'the relay to see the bridge go')
      const meanwhile = await send(2, 6)

      const b2 = await silentBridge(r, r.bridgeKey)
      await b2.sync()
      expect(ids(b2)).toEqual([...first.slice(2), ...meanwhile]) // 3, 4, 5, then 6, 7: none lost, none repeated, in order
      for (const id of ids(b2)) b2.ack(id, 'consumed')
      await b2.sync()
      await b2.close()
      const b3 = await silentBridge(r, r.bridgeKey)
      await b3.sync()
      expect(ids(b3)).toEqual([]) // everything was consumed: a third hello replays nothing
    })
  })
})

describe('h2 dedup vs buffer', () => {
  vi.setConfig({ testTimeout: t(30_000) })
  const DAY = 86_400_000
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  it('with BUFFER_DAYS=30, resending a message 9 days later is acked as the same message, not refused as a failed write', async () => {
    const c = fakeClock(new Date().toISOString())
    relay = await startTestRelay({ clock: c, env: { BUFFER_DAYS: '30' } })
    const r = relay
    const app = await kit(r).connectedApp({ visible: false })
    const sent = await app.sendMessage('general', 'are you there')
    const first = await app.expectFrame('ack', (f) => f.ref === sent.id)
    c.set(c.now() + 9 * DAY)
    r.runtime.hub.sweep()
    expect(r.runtime.store.outboxRow(String(sent.id))).toBeDefined()
    app.send(sent)
    const answer = await Promise.race([
      app.expectFrame('ack', (f) => f.ref === sent.id && f !== first).then(() => 'ack'),
      app.expectFrame('error', (f) => f.ref === sent.id).then((f) => `error ${f.code}: ${f.message}`),
    ])
    expect(answer).toBe('ack')
  })
})

describe('restore seq', () => {
  // After `restore-snapshot`, the relay must not hand out seqs the phone has already seen, or the phone's catch-up skips new rows.
  vi.setConfig({ testTimeout: t(60_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('restore-snapshot and the phone catch-up', () => {
    it('a phone that saw seqs past the snapshot still gets replies stored after the restore', async () => {
      relay = await startTestRelay()
      const dir = relay.dir
      const bridgeKey = relay.bridgeKey
      let k = kit(relay)
      const app = await k.connectedApp()
      let bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
      bridge.reply('general', 'before snapshot')
      await app.expectFrame('reply', (f) => f.message.text === 'before snapshot')
      mkdirSync(join(dir, 'snapshots'), { recursive: true })
      const name = 'relay-20261201T000000000Z-before-v9.9.9.sqlite'
      relay.runtime.store.db.prepare('VACUUM INTO ?').run(join(dir, 'snapshots', name))
      for (let i = 0; i < 5; i++) {
        bridge.reply('general', `broken build ${i}`)
        await app.expectFrame('reply', (f) => f.message.text === `broken build ${i}`)
      }
      const seenSeq = app.lastSeq
      await app.close()
      await bridge.close()
      await relay.stopKeepData()
      restoreSnapshot(dir, name)
      relay = await startTestRelay({ dir, bridgeKey })
      k = kit(relay)
      bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
      for (let i = 0; i < 8; i++) bridge.reply('general', `after restore ${i}`)
      const count = () =>
        (relay!.runtime.store.db.prepare('select count(*) n from core_events').get() as { n: number }).n
      await waitFor(() => count() >= 1 + 8, t(10_000))
      const phone = k.app({ lastSeq: seenSeq })
      await phone.connect()
      await sleep(t(500))
      const got = JSON.stringify((phone as unknown as { rec: { frames: unknown[] } }).rec.frames)
      // with or without a reset, every row stored after the restore must reach the phone
      for (let i = 0; i < 8; i++)
        expect(got.includes(`after restore ${i}`), `phone never got "after restore ${i}"`).toBe(true)
    })
  })
})

describe('hunt history stuck', () => {
  let relay: TestRelay
  beforeEach(async () => {
    relay = await startTestRelay()
  })
  afterEach(async () => {
    await relay.stop()
  })

  it(
    'scroll-back with the Mac away never answers an empty page with has_more, which the app can only ask again unchanged',
    async () => {
      const k = kit(relay)
      const app = await k.connectedApp()
      for (let i = 0; i < HISTORY_SCAN_CAP + 60; i++) {
        const card = composePermissionCard({
          request: { request_id: 'abcde', tool_name: 'Read', description: 'Read a file', input_preview: '/a.txt' },
          card_id: `c_${newUlid()}`,
          thread_id: 'general',
          now: Date.now(),
          client_version: '2.1.234',
        })
        relay.runtime.store.appendEvent({
          frame: { type: 'card.create', id: newUlid(), card },
          audience: 'app',
          threadId: 'general',
        })
      }
      const req = await app.sign({
        ...mkFrame('history.request'),
        request_id: newUlid(),
        thread_id: 'general',
        limit: 50,
      })
      app.send(req)
      const res = await app.expectFrame('history.page', (f) => f.request_id === req.request_id)
      const messages = res.messages as unknown[]
      // A page with no row must not say more follows; saying the Mac is away keeps the button for its return.
      expect(messages.length === 0 && res.has_more).toBe(false)
      expect(res.unavailable).toBe('mac_offline')
    },
    t(60_000),
  )
})

describe('catchup snapshot', () => {
  // A device that was away for days gets the newest state in one frame, not every missed one (src/core/catchup-snapshot.ts).
  vi.setConfig({ testTimeout: t(30_000) })

  describe('back after a long absence', () => {
    let relay: TestRelay
    let bridge: FakeBridge
    beforeEach(async () => {
      relay = await startTestRelay()
      bridge = await kit(relay).bridge({ verifyOwner: false, autoReply: false }).connect()
    })
    afterEach(async () => {
      await relay.stop()
    })
    const stored = () => relay.runtime.store.maxSeq()
    const settle = async () => {
      const nonce = `n${Math.random().toString(36).slice(2, 10)}`
      bridge.send({ type: 'ping', nonce })
      await bridge.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in', timeoutMs: 15_000 })
    }
    const back = async (lastSeq: number, features = [CATCHUP_SNAPSHOT_FEATURE]) => {
      const app = kit(relay).app({ lastSeq, features })
      await app.connect()
      return app
    }

    const card = (title: string, thread_id = 'general', extra: Record<string, unknown> = {}) =>
      bridge.createCard({ thread_id, title, ...extra })
    const end = (c: { id: string }, reason?: string) =>
      bridge.send({ type: 'card.update', card_id: c.id, state: 'expired', ...(reason ? { reason } : {}) })
    /** Every frame the same device would have been paged, for what the snapshot must agree with. */
    const paged = async (since: number) => {
      const app = await back(since, [])
      for (let page = await app.expectFrame('catchup.batch'); page.more; ) {
        const from = page.to_seq
        app.send({ type: 'catchup.request', since_seq: from })
        page = await app.expectFrame('catchup.batch', (f) => f.from_seq === from + 1)
      }
      return app.rec.of('catchup.batch', 'in').flatMap((b) => b.frames) as Array<Record<string, unknown>>
    }

    it('gets one snapshot that agrees with a full replay for everything the device held', async () => {
      let seed = 7
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648
        return Math.floor((seed / 2147483648) * n)
      }
      const threads = ['general', 'trips', 'calm']
      const at = () => threads[rnd(3)] as string
      const cards = Array.from({ length: 30 }, (_, i) => card(`Held ${i}`, at()))
      const views = Array.from({ length: 12 }, () => `av_${newUlid()}`)
      await settle()
      const since = stored()
      for (let i = 0; i < 700; i++) {
        const c = cards[rnd(cards.length)] as { id: string }
        const pick = rnd(6)
        if (pick === 0) cards.push(card(`New ${i}`, at()))
        else if (pick === 1) end(c, [undefined, 'expired', 'withdrawn'][rnd(3)])
        else if (pick === 2)
          bridge.send({
            type: 'app.update',
            view_id: views[rnd(views.length)],
            thread_id: 'general',
            state: ['superseded', 'closed', 'revoked'][rnd(3)],
          })
        else bridge.reply(at(), `line ${i}`)
      }
      await settle()
      const replay = await paged(since)
      const snap = await (await back(since)).expectFrame('catchup.snapshot')
      const states = new Map<unknown, unknown>()
      const viewStates = new Map<unknown, unknown>()
      for (const f of replay) {
        if (f.type === 'card.update') states.set(f.card_id, f.state)
        if (f.type === 'app.update') viewStates.set(f.view_id, f.state)
      }
      for (const c of cards.slice(0, 30)) {
        const now = snap.cards.find((x) => x.id === c.id)?.state
        expect([c.id, now ?? (snap.pending.includes(c.id as never) ? undefined : 'missing')]).toEqual([
          c.id,
          states.get(c.id),
        ])
      }
      expect(snap.to_seq).toBe(stored())
      expect([...snap.threads].sort()).toEqual([...threads].sort()) // the loop below is about all of them
      expect(new Map(snap.app_states.map((v) => [v.view_id, v.state]))).toEqual(viewStates)
      for (const thread of snap.threads) {
        const rows = snap.messages.filter((m) => m.thread_id === thread && m.text?.startsWith('line'))
        const said = replay.flatMap((f) =>
          f.type === 'reply' ? [f.message as { thread_id: string; text: string }] : [],
        )
        expect(rows.map((m) => m.text)).toEqual(
          said
            .filter((m) => m.thread_id === thread)
            .slice(-rows.length)
            .map((m) => m.text),
        )
      }
    })
  })
})

describe('features cap', () => {
  // The features cap: a bridge hello may list up to FEATURES_MAX features (an older relay took FEATURES_MAX_V1 and refused
  // the hello over it), and what the relay passes on to an app stays at FEATURES_MAX_V1, the most an older app reads.
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const names = (n: number) => Array.from({ length: n }, (_, i) => `f${String(i).padStart(2, '0')}/1`)

  async function helloWith(features: string[]) {
    const clock = fakeClock()
    relay = await startTestRelay({ clock })
    const sent: Array<Record<string, unknown>> = []
    const closes: number[] = []
    const sock = relay.runtime.hub.attachBridge(
      {
        send: (t: string) => void sent.push(JSON.parse(t)),
        close: (c: number) => void closes.push(c),
        terminate: () => {},
      },
      { ip: '198.51.100.5', relayHost: 'relay.example.com' },
    )
    sock.onMessage(
      JSON.stringify({
        v: 1,
        type: 'hello',
        id: '01JBF3V7Q8K2M4N6P8R0S2T41M',
        ts: new Date(clock.now()).toISOString(),
        role: 'bridge',
        key_id: relay.bridgeKey.keyId,
        sig: await signChallenge(relay.bridgeKey.privateKey, sent[0] as never),
        client: { name: 'bridge', version: '1', features },
        agent_config_rev: 0,
      }),
    )
    await waitFor(() => sent.some((f) => f.type === 'ready') || closes.length > 0, 4000, 'an answer to the hello')
    return { sent, closes }
  }

  describe('the features cap', () => {
    it(`takes a bridge hello with ${FEATURES_MAX} features`, async () => {
      const { sent, closes } = await helloWith(names(FEATURES_MAX))
      expect(closes).toEqual([])
      const ready = sent.find((f) => f.type === 'ready')
      const features = (ready?.features ?? []) as string[]
      expect(features).toContain(WIDE_FEATURES_FEATURE) // the bridge learns it may send that many
      expect(features.length).toBeLessThanOrEqual(FEATURES_MAX_V1) // an older bridge reads this ready
    })
  })

  describe('the relay feature list past 20 (ready-64/1)', () => {
    const EXTRA = names(8).map((n) => `new-${n}`)
    const readyFeatures = async (features: string[]) => {
      const { sent, closes } = await helloWith(features)
      expect(closes).toEqual([])
      return ((sent.find((f) => f.type === 'ready')?.features ?? []) as string[]).slice()
    }

    it('21 or more reach a bridge that lists ready-64/1; an older bridge gets its V1 ones unchanged', async () => {
      const before = await readyFeatures(['schedules/1'])
      await (relay as TestRelay | null)?.stop()
      relay = null
      for (const f of EXTRA) registerRelayFeature(f)
      const old = await readyFeatures(['schedules/1'])
      await (relay as TestRelay | null)?.stop()
      relay = null
      const wide = await readyFeatures(['schedules/1', READY_WIDE_FEATURE])
      expect(old).toEqual(before) // registering more changes nothing for an older bridge
      expect(old).toHaveLength(FEATURES_MAX_V1 - 1) // undo/1 keeps its place in the frozen list; no relay has it any more
      expect(wide.length).toBeGreaterThan(FEATURES_MAX_V1)
      expect(wide.slice(0, old.length)).toEqual(old)
      for (const f of EXTRA) expect(wide).toContain(f)
      expect(new Set(wide).size).toBe(wide.length)
    })
  })
})

describe('misc', () => {
  // Remaining WP1 behaviour: catch-up summary, owner-frame forwarding, fan-out of bridge frames, keep-alive, logs.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  /** The row enrollment writes: the hub passes an ok pin on only for a device it knows (test-auth writes none). */
  const addDevice = (r: TestRelay, id: string) =>
    r.runtime.store.db
      .prepare(
        'insert into auth_devices (id, name, pubkey_jwk, binding, pinned, revoked, created_at) values (?, ?, ?, ?, 0, 0, ?)',
      )
      .run(id, 'phone', '{}', 'b', Date.now())

  describe('bridge frames reach the apps', () => {
    it('transcript, receipt, status, inbox.update, thread.archive and device.pinned are fanned out; receipts and transcripts stick to history', async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const app = await k.connectedApp()
      const bridge = await k.bridge({ verifyOwner: false, autoReply: false }).connect()
      addDevice(relay, app.device.deviceId)
      const sent = await app.sendMessage('general', 'hello')
      await bridge.expectFrame('message', (f) => f.id === sent.id, { direction: 'in' })
      bridge.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'delivered' })
      await app.expectFrame('receipt', (f) => f.state === 'delivered')
      bridge.send({ type: 'transcript', message_id: sent.client_msg_id, text: 'hello', engine: 'test', status: 'done' })
      await app.expectFrame('transcript', (f) => f.text === 'hello')
      bridge.send({ type: 'status', thread_id: 'general', state: 'working', since: new Date().toISOString() })
      await app.expectFrame('status', (f) => f.state === 'working')
      bridge.send({ type: 'inbox.update', event_id: newId('e'), state: 'done' })
      await app.expectFrame('inbox.update')
      bridge.send({ type: 'thread.archive', thread_id: 'general' })
      await app.expectFrame('thread.archive')
      bridge.send({ type: 'device.pinned', device_id: app.device.deviceId, ok: true })
      await app.expectFrame('device.pinned', (f) => f.ok)
      app.send({ type: 'history.request', request_id: 'h', thread_id: 'general', limit: 10 })
      const page = await app.expectFrame('history.page')
      const mine = page.messages.find((m) => m.id === sent.client_msg_id)
      expect(mine?.receipt).toBe('delivered')
      expect(mine?.transcript?.text).toBe('hello')
    })

    it('device.pinned ok raises a "New device pinned" push when nobody is looking', async () => {
      relay = await startTestRelay()
      relay.runtime.store.putSub({
        endpoint: 'https://push.example.com/send/ENDPOINTMARK',
        keys: { p256dh: 'P256MARK', auth: 'AUTHMARK' },
      })
      const k = kit(relay)
      const bridge = await k.bridge().connect()
      addDevice(relay, 'd_aaaaaaaaaaaaaaaaaaaa')
      bridge.send({ type: 'device.pinned', device_id: 'd_aaaaaaaaaaaaaaaaaaaa', ok: true })
      await waitFor(() => (relay?.transport.sent.length ?? 0) === 1, 3000, 'push')
      expect(relay.transport.sent[0]?.payload.notification.body).toBe('New device pinned')
    })

    it('a paired device that signed in again raises the sign-in push, not "New device pinned"', async () => {
      relay = await startTestRelay()
      relay.runtime.store.putSub({
        endpoint: 'https://push.example.com/send/ENDPOINTMARK',
        keys: { p256dh: 'P256MARK', auth: 'AUTHMARK' },
      })
      const bridge = await kit(relay).bridge().connect()
      // a device the relay does not know, or revoked, raises nothing, `again` or not
      bridge.send({ type: 'device.pinned', device_id: 'd_bbbbbbbbbbbbbbbbbbbb', ok: true, again: true })
      addDevice(relay, 'd_cccccccccccccccccccc')
      relay.runtime.store.db.exec("update auth_devices set revoked = 1 where id = 'd_cccccccccccccccccccc'")
      bridge.send({ type: 'device.pinned', device_id: 'd_cccccccccccccccccccc', ok: true, again: true })
      bridge.send({ type: 'ping', nonce: 'refused' })
      await bridge.expectFrame('pong', (f) => f.nonce === 'refused', { direction: 'in' })
      expect(relay.transport.sent).toEqual([])
      addDevice(relay, 'd_aaaaaaaaaaaaaaaaaaaa')
      bridge.send({ type: 'device.pinned', device_id: 'd_aaaaaaaaaaaaaaaaaaaa', ok: true, again: true })
      await waitFor(() => (relay?.transport.sent.length ?? 0) === 1, 3000, 'push')
      expect(relay.transport.sent[0]?.payload.notification.body).toBe('New sign-in to Talos')
    })
  })

  describe('logs', () => {
    it('never contain message text, card text, push subscription secrets, bridge key ids or signatures', async () => {
      const lines: string[] = []
      const rec = (level: string) => (obj: object | string, msg?: string) =>
        void lines.push(`${level} ${JSON.stringify(obj)} ${msg ?? ''}`)
      const log: Logger = {
        debug: rec('debug'),
        info: rec('info'),
        warn: rec('warn'),
        error: rec('error'),
        child: () => log,
      }
      relay = await startTestRelay({ log, env: { LOG_LEVEL: 'debug' } })
      relay.runtime.store.putSub({
        endpoint: 'https://push.example.com/send/ENDPOINTMARK',
        keys: { p256dh: 'P256MARK', auth: 'AUTHMARK' },
      })
      const k = kit(relay)
      const app = await k.connectedApp({ visible: false })
      const bridge = await k.bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk } }).connect()
      const sent = await app.sendMessage('general', 'LOGMARK-private-words')
      await app.expectFrame('reply', (f) => f.message.text?.includes('LOGMARK') === true)
      bridge.createCard({ thread_id: 'general', title: 'LOGMARK-card' })
      await app.expectFrame('card.create')
      // The pushes for the reply and the card have gone out (the sender is asked once per push) and their log lines are in.
      await waitFor(() => (relay?.transport.sent.length ?? 0) >= 2, 3000, 'a push for the reply and one for the card')
      await waitFor(() => lines.some((l) => l.includes('push')), 3000, 'a log line about the push')
      const all = lines.join('\n')
      expect(all).not.toContain('LOGMARK')
      for (const secret of ['ENDPOINTMARK', 'P256MARK', 'AUTHMARK']) expect(all).not.toContain(secret)
      expect(all).toContain('push') // a push was tried, so the lines above had the chance to leak the subscription
      expect(all).not.toContain(sent.osig)
      expect(all).not.toContain(relay.bridgeKey.keyId)
    })
  })
})

describe('clock step', () => {
  // A clock that steps backwards (NTP correction, a restored VM) must not stall token buckets: found by the e2e suite, where
  // the relay clock is moved back 20 minutes and every app frame then sat in the queue until the clock caught up.
  function clock(start = 1_000_000_000_000) {
    const c = { t: start, now: () => c.t, setTimeout: () => 0, clearTimeout: () => {} }
    return c
  }

  describe('token buckets and a backwards clock', () => {
    it('the per-socket frame budget keeps working after the clock steps back', () => {
      const c = clock()
      const b = new FrameBudget(c)
      for (let i = 0; i < 60; i++) expect(b.allow()).toBe(true)
      expect(b.allow()).toBe(false)
      c.t -= 20 * 60_000
      expect(b.allow()).toBe(false) // nothing was refilled by going backwards...
      c.t += 1000
      expect(b.allow()).toBe(true) // ...and one second later it refills normally
    })

    it('a rate-limit bucket refills at its normal pace after a backwards step', () => {
      const c = clock()
      const r = new RateLimiter(c)
      for (let i = 0; i < 10; i++) expect(r.take('auth', 'ip').ok).toBe(true)
      expect(r.take('auth', 'ip').ok).toBe(false) // empty: 10 per minute
      c.t -= 20 * 60_000
      expect(r.take('auth', 'ip').ok).toBe(false)
      c.t += 7000 // seven seconds later, one token (10 per 60 s) is back
      expect(r.take('auth', 'ip').ok).toBe(true)
    })

    it('five bad hellos block an address for an hour, and no longer', () => {
      const clock = fakeClock()
      const guard = new HelloGuard(clock)
      for (let i = 0; i < 5; i++) guard.fail('192.0.2.1')
      clock.advance(59 * 60_000)
      expect([guard.isBlocked('192.0.2.1'), guard.isBlocked('192.0.2.2')]).toEqual([true, false])
      clock.advance(60_000)
      expect(guard.isBlocked('192.0.2.1')).toBe(false)
    })
  })
})
