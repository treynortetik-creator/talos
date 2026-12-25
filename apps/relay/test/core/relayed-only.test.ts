// gate-reads: apps/relay/src/core/hub-bridge-frames.ts apps/relay/src/session/index.ts apps/relay/src/core/hub-app-frames.ts
// Frames the relay hands on to the right socket and keeps nothing of.

import { readFileSync } from 'node:fs'
import {
  BUG_WEBHOOK_URL_RULE,
  createDeviceKey,
  FILES_PUT_ANSWER_MS,
  newId,
  newUlid,
  parseHeartbeatTestResult,
  QUIET_LINES_FEATURE,
  REPLY_PARTIAL_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  signOwnerFrame,
} from '@talos-app/protocol'
import { type FakeApp, FakeBridge, fakeClock, mkFrame, sleep, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, test, vi } from 'vitest'
import { EPHEMERAL_TTL_MS, EphemeralRouter } from '../../src/core/ephemeral.ts'
import { register } from '../../src/session/index.ts'
import { createFakeServices } from '../helpers/fake-services.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit, silentBridge } from './helpers.ts'

describe('ephemeral ttl', () => {
  // How long the relay waits for the Mac's answer to a signed request (core/ephemeral.ts): 30 s for a read, longer for a
  // route that says so. An upload into a thread's folder (`files.put`) waits FILES_PUT_ANSWER_MS, because the Mac fetches the
  // file before it answers; an answer past 30 s still reaches the asker there, and is dropped for a plain read.
  function router() {
    let t = 1_000_000
    const sent: Array<Record<string, unknown>> = []
    const toMac: unknown[] = []
    const r = new EphemeralRouter({
      clock: { now: () => t, setTimeout: () => 0, clearTimeout: () => {} },
      log: { info() {}, warn() {}, error() {}, debug() {} } as never,
      bridgeOnline: () => true,
      sendBridge: (f) => void toMac.push(f),
      sendToApp: (_s, raw) => {
        sent.push(raw)
        return true
      },
      appError: () => {},
    })
    return { r, sent, toMac, later: (ms: number) => (t += ms) }
  }

  describe('how long a signed request waits for its answer', () => {
    it('an upload waits two minutes; a read is forgotten after 30 s', () => {
      const { r, sent, later } = router()
      r.register('files.put', 'files.put_result', null, FILES_PUT_ANSWER_MS)
      r.register('files.list', 'files.listing')
      r.onRequest('s1', { id: 'f1', type: 'files.put', request_id: 'r1' }, {})
      r.onRequest('s1', { id: 'f2', type: 'files.list', request_id: 'r2' }, {})
      later(EPHEMERAL_TTL_MS + 1000)
      r.onResponse({ type: 'files.put_result', request_id: 'r1' }, { type: 'files.put_result', request_id: 'r1' })
      r.onResponse({ type: 'files.listing', request_id: 'r2' }, { type: 'files.listing', request_id: 'r2' })
      expect(sent.map((s) => s.type)).toEqual(['files.put_result'])
      expect(FILES_PUT_ANSWER_MS).toBeGreaterThan(EPHEMERAL_TTL_MS)
    })

    it('a sign-in to a tool server can be started only a few times a minute', () => {
      const { r, toMac } = router()
      r.register('mcp_sign_in_start', 'mcp_sign_in_started', 'mcp_sign_in')
      for (let i = 0; i < 9; i++) {
        r.onRequest('s1', { id: `f${i}`, type: 'mcp_sign_in_start', request_id: `r${i}` }, {})
        r.onResponse({ type: 'mcp_sign_in_started', request_id: `r${i}` } as never, {})
      }
      expect(toMac).toHaveLength(6)
    })
  })
})

describe('files sent relay', () => {
  // Files -> Sent through the REAL relay hub: a signed `files.sent` goes to the Mac and its `files.sent_list` comes back to the
  // asking socket. The answer had no case in the hub's bridge-frame switch, so it was dropped and the app timed out with "Your
  // Mac is offline" (Delphi's simulator, 2026-11-14) while every test passed against the testkit's fake relay. The second test
  // keeps the switch and the protocol's list of answers in step, so the next new answer cannot be dropped the same way.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('files.sent through the real relay', () => {
    it("reaches the Mac, and the Mac's list reaches the asker", async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const app = await k.connectedApp()
      const pinned = { [app.device.deviceId]: app.device.publicJwk }
      const bridge = await k.bridge({ pinnedDevices: pinned, autoReply: false }).connect()
      const ask = await app.sign({
        ...mkFrame('files.sent'),
        request_id: newUlid(),
        filters: { type: 'all', name: '', thread_ids: [], from: 'any', after: null, before: null },
        cursor: null,
        limit: 50,
      })
      app.send(ask)
      await bridge.expectFrame('files.sent', (x) => x.id === ask.id, { direction: 'in' })
      bridge.send({ ...mkFrame('files.sent_list'), request_id: ask.request_id, files: [], next_cursor: null, days: 90 })
      await app.expectFrame('files.sent_list', (x) => x.request_id === ask.request_id, { direction: 'in' })
    })
  })
})

describe('nyx read relay', () => {
  // The Memory view's read of Nyx through the REAL relay hub: a signed `nyx.read` goes to the Mac, and its `nyx.read_result` comes
  // back to the asking socket and no other. Run against the real hub, not the testkit's fake, so a route the hub lacks is caught.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  describe('nyx read through the real relay', () => {
    it("nyx.read reaches the Mac, and the Mac's answer reaches only the asker", async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const app = await k.connectedApp()
      const other = await k.connectedApp()
      const pinned = { [app.device.deviceId]: app.device.publicJwk, [other.device.deviceId]: other.device.publicJwk }
      const bridge = await k.bridge({ pinnedDevices: pinned, autoReply: false }).connect()
      const ask = await app.sign({ ...mkFrame('nyx.read'), request_id: newUlid(), op: 'status' })
      app.send(ask)
      await bridge.expectFrame('nyx.read', (x) => x.id === ask.id, { direction: 'in' })
      bridge.send({ ...mkFrame('nyx.read_result'), request_id: ask.request_id, state: 'signed_in' })
      const got = await app.expectFrame('nyx.read_result', (x) => x.request_id === ask.request_id, { direction: 'in' })
      expect(got.state).toBe('signed_in')
      await expect(
        other.expectFrame('nyx.read_result', (x) => x.request_id === ask.request_id, {
          direction: 'in',
          timeoutMs: 300,
        }),
      ).rejects.toThrow()
    })
  })
})

describe('session list relay', () => {
  vi.setConfig({ testTimeout: t(20_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const at = new Date().toISOString()
  const sessions = [
    {
      id: 'bg_sample_1',
      kind: 'background',
      title: 'Run the test suite',
      status: 'working',
      thread_id: 'general',
      output: 'available',
      updated_at: at,
    },
  ]

  describe('session.list through the real relay', () => {
    it('is forgotten when the Mac drops: a later app is never shown a "working" row from a Mac that is away', async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const b = await silentBridge(relay, relay.bridgeKey)
      b.send({ type: 'session.list', sessions, at })
      await b.sync()
      await b.close()
      await waitFor(() => !relay?.runtime.hub.bridgeOnline(), 10_000, 'bridge offline')
      const late = await k.connectedApp()
      const ready = late.rec.of('ready', 'in')[0] as Record<string, unknown>
      expect(ready.session_list).toBeUndefined()
    })
  })
})

describe('quiet lines relay', () => {
  // The last lines of a quiet pane (protocol quiet-lines.ts) cross the relay as an EPHEMERAL frame: sent live, only to an app whose hello listed
  // quiet-lines/1, never stored (a reconnecting app is not sent it again), and listed by the relay in its `ready` so a bridge knows to send it.
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const lines = (messageId: string) => ({
    type: 'quiet.lines' as const,
    message_id: messageId,
    thread_id: 'general',
    lines: ['Reading the file', 'Running the tests'],
  })

  describe('quiet.lines through the relay', () => {
    it('is not stored: an app that connects afterwards is not sent it, in catch-up or otherwise', async () => {
      relay = await startTestRelay({ clock: fakeClock('2026-11-26T15:00:00.000Z') })
      const k = kit(relay)
      const first = await k.connectedApp({ visible: false, features: [QUIET_LINES_FEATURE] })
      const bridge = await k
        .bridge({ pinnedDevices: { [first.device.deviceId]: first.device.publicJwk }, autoReply: false })
        .connect()
      const id = newId('m')
      bridge.send(lines(id))
      await first.expectFrame('quiet.lines', (f) => f.message_id === id)
      const later = await k.connectedApp({
        deviceKey: first.device,
        visible: false,
        lastSeq: 0,
        features: [QUIET_LINES_FEATURE],
      })
      await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window
      expect(later.rec.frames.some((r) => r.raw.type === 'quiet.lines')).toBe(false)
    })
  })
})

describe('reply partial relay', () => {
  // The agent's reply as it is being written (protocol reply.partial) crosses the relay as an ephemeral frame: sent live, only to a visible
  // app whose hello listed reply-partial/1, never stored, counted, pushed or replayed.
  vi.setConfig({ testTimeout: t(30_000) })
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const partial = (text: string) => ({
    type: 'reply.partial' as const,
    thread_id: 'general',
    key: 'toolu_01',
    text,
    state: 'writing' as const,
  })
  const FEATURE = { features: [REPLY_PARTIAL_FEATURE] }
  const count = (a: { rec: { frames: Array<{ raw: Record<string, unknown> }> } }) =>
    a.rec.frames.filter((r) => r.raw.type === 'reply.partial').length

  describe('reply.partial through the relay', () => {
    it('goes live to a visible app that listed the feature, not to one that did not, not to a hidden one', async () => {
      relay = await startTestRelay({ clock: fakeClock('2026-12-22T12:00:00.000Z') })
      const k = kit(relay)
      const withIt = await k.connectedApp({ visible: true, ...FEATURE })
      const without = await k.connectedApp({ visible: true })
      const hidden = await k.connectedApp({ visible: false, ...FEATURE })
      const bridge = await k
        .bridge({
          pinnedDevices: {
            [withIt.device.deviceId]: withIt.device.publicJwk,
            [without.device.deviceId]: without.device.publicJwk,
            [hidden.device.deviceId]: hidden.device.publicJwk,
          },
          autoReply: false,
        })
        .connect()
      bridge.send(partial('Half of an ans'))
      const got = await withIt.expectFrame('reply.partial', (f) => f.thread_id === 'general')
      expect(got.text).toBe('Half of an ans')
      await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window: the other apps are sent nothing
      expect(count(without)).toBe(0)
      expect(count(hidden)).toBe(0)
      // `gone` also reaches a hidden app that listed the feature: it may hold an old row
      bridge.send({ ...partial(''), state: 'gone' as const })
      await hidden.expectFrame('reply.partial', (f) => f.state === 'gone')
      await withIt.expectFrame('reply.partial', (f) => f.state === 'gone')
      await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window: the other app is sent nothing
      expect(count(without)).toBe(0)
    })
  })
})

describe('thread trace relay', () => {
  // "Behind the curtain" through the REAL relay hub: a signed `thread.trace.request` from the paired own app reaches the Mac, and the answer
  // comes back to the asking socket only. The request had no case in the hub's app-frame switch, so the real relay dropped it while the
  // testkit's fake passed it on (found by frame-table-fake-vs-real). The last test keeps the switch and the protocol's list of signed reads
  // in step, so the next new read cannot be dropped the same way.
  vi.setConfig({ testTimeout: t(30_000) })

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  const ask = (
    app: { sign(f: Record<string, unknown>): Promise<Record<string, unknown>> },
    extra: Record<string, unknown> = {},
  ) =>
    app.sign({
      ...mkFrame('thread.trace.request'),
      request_id: newUlid(),
      thread_id: 'general',
      after_seq: 0,
      limit: 50,
      ...extra,
    })

  describe('thread.trace.request through the real relay', () => {
    it('reaches the Mac from the paired own app, and the answer reaches that socket only', async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const app = await k.connectedApp()
      const other = await k.connectedApp()
      const bridge = await k
        .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
        .connect()
      const f = await ask(app, { before_seq: 0, live: true })
      app.send(f)
      await bridge.expectFrame('thread.trace.request', (x) => x.id === f.id, { direction: 'in' })
      bridge.send({
        ...mkFrame('thread.trace.response'),
        request_id: f.request_id,
        thread_id: 'general',
        events: [],
        next_seq: 0,
        has_more: false,
      })
      await app.expectFrame('thread.trace.response', (x) => x.request_id === f.request_id, { direction: 'in' })
      expect(other.rec.frames.some((r) => r.direction === 'in' && r.raw.type === 'thread.trace.response')).toBe(false)
    })

    it('from a device the Mac has not pinned it is refused exactly as another signed read is (the Mac checks the pin)', async () => {
      relay = await startTestRelay()
      const k = kit(relay)
      const app = await k.connectedApp()
      await k.bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false }).connect()
      const stranger = await createDeviceKey()
      const signed = (type: string, body: Record<string, unknown>) =>
        signOwnerFrame(
          { ...mkFrame(type), request_id: newUlid(), ...body, device_id: stranger.deviceId },
          stranger.privateKey,
        )
      const trace = await signed('thread.trace.request', { thread_id: 'general', after_seq: 0, limit: 50 })
      const memory = await signed('memory.tree', { root_id: null, path: '', cursor: null })
      app.send(trace)
      app.send(memory)
      const refusedTrace = await app.expectFrame('error', (x) => x.ref === trace.id, { direction: 'in' })
      const refusedMemory = await app.expectFrame('error', (x) => x.ref === memory.id, { direction: 'in' })
      expect(refusedTrace.code).toBe(refusedMemory.code)
      expect(refusedTrace.code).toBe('device_not_pinned')
    })
  })
})

describe('heartbeat frames', () => {
  // HB5: the real relay passes heartbeat.test / heartbeat.test_result the way it passes the schedule frames (docs/SCHEDULES.md S4):
  // same owner check, nothing stored, answer routed to the asking socket only, mac_offline at once, rate limited. The results
  // are the committed fixtures in packages/testkit/fixtures/heartbeat-frames.
  vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself

  const fx = (n: string) =>
    JSON.parse(
      readFileSync(new URL(`../../../../packages/testkit/fixtures/heartbeat-frames/${n}`, import.meta.url), 'utf8'),
    )
  const CONFIG = fx('config.json').config as Record<string, unknown>

  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  async function world(
    o: {
      clock?: ReturnType<typeof fakeClock>
      bridge?: boolean
      features?: string[]
      result?: string
      delayMs?: number
    } = {},
  ) {
    relay = await startTestRelay(o.clock ? { clock: o.clock } : {})
    const k = kit(relay)
    const app = await k.connectedApp()
    const bridge =
      o.bridge === false
        ? null
        : await k
            .bridge({
              pinnedDevices: { [app.device.deviceId]: app.device.publicJwk },
              autoReply: false,
              heartbeatTest: () => fx(o.result ?? '01-test-pass.json').result,
              ...(o.delayMs ? { heartbeatDelayMs: o.delayMs } : {}),
              ...(o.features ? { features: o.features } : {}),
            })
            .connect()
    return { relay, k, app, bridge }
  }
  /** Everything this socket sent before this has been handled (and what the relay sent to it before the answer has arrived): the relay answers one socket's frames in order. */
  const handled = async (s: FakeApp | FakeBridge) => {
    const nonce = `after-${Math.random().toString(36).slice(2, 10)}`
    if ('device' in s) s.send(mkFrame('ping', { nonce }))
    else s.send({ type: 'ping', nonce })
    await s.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
  }
  const rid = (f: object) => (f as { request_id: string }).request_id
  const inFrames = (a: { rec: { frames: Array<{ direction: string; raw: Record<string, unknown> }> } }, type: string) =>
    a.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === type).map((r) => r.raw)

  describe('heartbeat.test through the real relay', () => {
    it(
      'the bridge gets the signed bytes untouched, acks, and the result comes back to the asker, readable by the app parser',
      async () => {
        const { app, bridge } = await world()
        const f = await app.testHeartbeat(CONFIG)
        const ack = await app.expectFrame('ack', (x) => x.ref === f.id, { direction: 'in' })
        expect(ack.seq).toBeUndefined()
        const got = await app.expectFrame('heartbeat.test_result', (x) => x.request_id === rid(f), {
          direction: 'in',
        })
        expect(bridge?.rec.frames.find((r) => r.direction === 'in' && r.raw.id === f.id)?.raw).toEqual(f)
        const parsed = parseHeartbeatTestResult(got.result)
        expect(parsed.ok && parsed.result.sources.map((s) => s.id)).toEqual(['github', 'inbox'])
      },
      t(40_000),
    )

    it(
      'a frame with a bad signature gets an error and no result; one naming another device never reaches the bridge',
      async () => {
        const { app, bridge } = await world()
        const mk = (device_id: string) => ({
          ...mkFrame('heartbeat.test'),
          request_id: newUlid(),
          config: CONFIG,
          window_h: 24,
          with_agent: false,
          device_id,
          osig: 'A'.repeat(86),
        })
        const bad = mk(app.device.deviceId)
        app.send(bad)
        const e = await app.expectFrame('error', (x) => x.ref === bad.id, { direction: 'in', timeoutMs: 2000 })
        expect(e.code).toBe('sig_invalid')
        const other = mk('d_aaaaaaaaaaaaaaaaaaaaaa')
        app.send(other)
        await app.expectFrame('error', (x) => x.ref === other.id, { direction: 'in', timeoutMs: 2000 })
        await handled(bridge as FakeBridge)
        await sleep(t(150)) // timing-ok: negative window, from the error answered and the Mac's socket flushed: nothing was passed on
        expect(bridge?.rec.frames.some((r) => r.direction === 'in' && r.raw.id === other.id)).toBe(false)
        expect(inFrames(app, 'heartbeat.test_result')).toHaveLength(0)
      },
      t(40_000),
    )

    it(
      'R2-1: a different device cannot take a request over while the owner is connected',
      async () => {
        const { k, app, bridge } = await world({ delayMs: t(500) }) // a fake Mac's answer delay, on the real clock: scaled
        const other = await k.connectedApp() // a different device key
        const f = await app.testHeartbeat(CONFIG)
        await app.expectFrame('ack', (x) => x.ref === f.id, { direction: 'in' })
        const thief = await other.testHeartbeat(CONFIG, { requestId: rid(f) })
        const e = await other.expectFrame('error', (x) => x.ref === thief.id, { direction: 'in', timeoutMs: 2000 })
        expect(e.code).toBe('bad_frame')
        await app.expectFrame('heartbeat.test_result', (x) => x.request_id === rid(f), { direction: 'in' })
        await handled(other)
        await sleep(t(150)) // timing-ok: negative window, from the owner's result delivered: the other device got none
        expect(inFrames(other, 'heartbeat.test_result')).toHaveLength(0)
        expect(bridge?.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'heartbeat.test')).toHaveLength(
          1,
        )
      },
      t(60_000),
    )
  })
})

describe('option c', () => {
  // Option C at the relay (docs/OPTION-C.md): thread.session.control passes through like session.control; the last
  // workers.status is kept for `ready` and fanned out ephemerally. The relay reads neither.
  const fx = (n: string) =>
    JSON.parse(
      readFileSync(new URL(`../../../../packages/protocol/fixtures/frames/${n}.json`, import.meta.url), 'utf8'),
    ) as Record<string, unknown>

  function rig() {
    const f = createFakeServices()
    const extras: Array<() => Record<string, unknown>> = []
    ;(f.bus as unknown as { readyExtra: (fn: () => Record<string, unknown>) => void }).readyExtra = (fn) =>
      void extras.push(fn)
    register(f.services)
    return { ...f, ready: () => Object.assign({}, ...extras.map((e) => e())) }
  }

  describe('relay: Option C frames', () => {
    test('thread.session.control is queued durably for the bridge unchanged, once', async () => {
      const r = rig()
      r.bus.setBridgeOnline(true)
      const c = fx('thread.session.control')
      const replies = await r.bus.injectAppFrame(c, { deviceId: c.device_id as string })
      expect(replies[0]).toMatchObject({ type: 'ack', ref: c.id })
      expect(r.bus.toBridgeLog[0]?.frame).toBe(c)
      expect(r.bus.toBridgeLog[0]?.opts).toMatchObject({ durable: true })
      await r.bus.injectAppFrame(c, { deviceId: c.device_id as string })
      expect(r.bus.toBridgeLog).toHaveLength(1)
    })

    test('refused from another device, and mac_offline with the Mac away', async () => {
      const r = rig()
      const c = fx('thread.session.control')
      expect((await r.bus.injectAppFrame(c, { deviceId: 'd_aaaaaaaaaaaaaaaaaaaa' }))[0]).toMatchObject({
        type: 'error',
        code: 'unauthorized',
      })
      r.bus.setBridgeOnline(false)
      expect((await r.bus.injectAppFrame(c, { deviceId: c.device_id as string }))[0]).toMatchObject({
        type: 'error',
        code: 'mac_offline',
      })
    })
  })
})

describe('session', () => {
  // The relay's session module (docs/CLAUDE-CODE.md C2.5): last state and inventory kept for `ready`, state fanned out,
  // results passed to apps durably, a signed control queued durably for the bridge and never altered.
  const fx = (n: string) =>
    JSON.parse(
      readFileSync(new URL(`../../../../packages/protocol/fixtures/frames/${n}.json`, import.meta.url), 'utf8'),
    ) as Record<string, unknown>

  function rig() {
    const f = createFakeServices()
    const extras: Array<() => Record<string, unknown>> = []
    ;(f.bus as unknown as { readyExtra: (fn: () => Record<string, unknown>) => void }).readyExtra = (fn) =>
      void extras.push(fn)
    register(f.services)
    return { ...f, ready: () => Object.assign({}, ...extras.map((e) => e())) }
  }

  describe('relay session module', () => {
    test('a control result is acked to the bridge and sent to apps once, durably', async () => {
      const r = rig()
      const res = fx('session.control.result')
      const first = await r.bus.injectBridgeFrame(res)
      const again = await r.bus.injectBridgeFrame(res)
      expect(first[0]).toMatchObject({ type: 'ack', ref: res.id })
      expect(again[0]).toMatchObject({ type: 'ack', ref: res.id })
      expect(r.bus.toAppsLog).toHaveLength(1)
      expect(r.bus.toAppsLog[0]?.opts).toEqual({ durable: true })
    })

    test('refused: another device, or the Mac offline', async () => {
      const r = rig()
      const c = fx('session.control')
      const other = await r.bus.injectAppFrame(c, { deviceId: 'dev_someoneelse' })
      expect(other[0]).toMatchObject({ type: 'error', code: 'unauthorized' })
      const offline = await r.bus.injectAppFrame(c, { deviceId: c.device_id as string })
      expect(offline[0]).toMatchObject({ type: 'error', code: 'mac_offline' })
      expect(r.bus.toBridgeLog).toHaveLength(0)
    })
  })
})

describe('agent recover stepup', () => {
  // agent.recover through the real relay: a restart goes to the Mac and a repeated frame is queued once. A restore_last_good
  // from an old app is refused in plain words and never queued (restoring is done at the Mac now), token or no token,
  // trust mode or not, and the token is not spent.
  vi.setConfig({ testTimeout: t(20_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  async function rig() {
    r = await startRealRelay()
    const o = await r.owner()
    const app = r.app(o)
    await app.connect()
    const bridge = await new FakeBridge({
      relayWs: r.wsBase,
      key: r.bridgeKey,
      verifyOwner: false,
      consume: 'manual',
    }).connect()
    return { rel: r, o, app, bridge }
  }

  describe('agent.recover at the relay', () => {
    it('a restore from an old app is refused plainly, with or without a token, and never reaches the Mac or spends the token', async () => {
      const { rel, o, app, bridge } = await rig()
      const bare = await app.sendAgentRecover('restore_last_good')
      const e1 = await app.expectFrame('error', (e) => e.ref === bare.id)
      expect(e1.code).toBe('bad_frame')
      expect(e1.message).toContain('needs the Mac now')
      const stepup_token = 'from-an-old-app' // never checked since 2026-11-14
      const withToken = await app.sendAgentRecover('restore_last_good', { stepup_token })
      expect((await app.expectFrame('error', (e) => e.ref === withToken.id)).message).toContain('needs the Mac now')
      await sleep(t(80))
      expect(bridge.rec.of('agent.recover', 'in')).toHaveLength(0)
    })

    it('the same signed frame sent twice is queued once', async () => {
      const { app, bridge } = await rig()
      const f = await app.sendAgentRecover('restart')
      app.send(f)
      await sleep(t(120))
      expect(bridge.rec.of('agent.recover', 'in').map((x) => x.id)).toEqual([f.id])
    })
  })
})

describe('bug webhook setting', () => {
  // Where bug reports are sent (`bug_webhook_url`) is the owner's setting in the app's Settings: a signed tap (no passkey since
  // 2026-11-14); an address the webhook would never call is refused before it reaches the Mac; and the address never comes back
  // to a device, which sees only its host. Real relay, real signed owner frames.
  vi.setConfig({ testTimeout: t(20_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  async function rig() {
    r = await startRealRelay()
    const o = await r.owner()
    const app = r.app(o)
    await app.connect()
    const bridge = await new FakeBridge({
      relayWs: r.wsBase,
      key: r.bridgeKey,
      verifyOwner: false,
      consume: 'manual',
    }).connect()
    const cfg = { ...(app.rec.of('ready', 'in')[0]?.agent_config as object) } as Record<string, unknown>
    return { rel: r, o, app, bridge, cfg }
  }
  const URL_OK = 'https://hooks.example.com/services/T000/B000/secret-token-part'

  describe('config.patch of bug_webhook_url', () => {
    it('a field the app may not change, or an address that is no web address, is refused and never reaches the Mac', async () => {
      const { app, bridge } = await rig()
      const f = await app.sendConfigPatch(0, { relay_url: 'https://evil.example.com' })
      expect((await app.expectFrame('error', (e) => e.ref === f.id)).code).toBe('config_field_forbidden')
      expect(bridge.rec.of('config.patch', 'in')).toHaveLength(0)
      const bad = await app.sendConfigPatch(0, { bug_webhook_url: 'ftp://hooks.example.com/x' })
      expect((await app.expectFrame('error', (e) => e.ref === bad.id)).message).toBe(BUG_WEBHOOK_URL_RULE)
      expect(bridge.rec.of('config.patch', 'in')).toHaveLength(0)
    })

    it('a good address goes to the Mac; the address never comes back to a device, only its host', async () => {
      const { rel, o, app, bridge, cfg } = await rig()
      const f = await app.sendConfigPatch(0, { bug_webhook_url: URL_OK })
      await bridge.expectFrame('config.patch', (x) => x.id === f.id, { direction: 'in' })
      // the Mac saves it and syncs back: the app gets the host, never the address (whose path is the token)
      bridge.send({ type: 'config.sync', config: { ...cfg, rev: 2, bug_webhook_url: URL_OK }, rev: 2 })
      const sync = await app.expectFrame('config.sync', (x) => x.rev === 2)
      expect(sync.config.bug_webhook_host).toBe('hooks.example.com')
      // (the app's own outgoing patch has it, of course: only what comes IN is the question)
      expect(JSON.stringify(app.rec.frames.filter((x) => x.direction === 'in').map((x) => x.raw))).not.toContain(
        'secret-token-part',
      )
      // catch-up never replays the patch that carried it, to this device or another (the review of 2026-11-11 found it did)
      const other = rel.app(await rel.owner())
      await other.connect()
      for (const dev of [app, other]) {
        dev.send({ type: 'catchup.request', since_seq: 0 })
        const batch = await dev.expectFrame('catchup.batch', undefined, { direction: 'in', since: dev.rec.length - 1 })
        expect(JSON.stringify(batch)).not.toContain('secret-token-part')
      }
      // and a reconnecting device's `ready` says the same
      const again = rel.app(o)
      await again.connect()
      const ready = again.rec.of('ready', 'in')[0]
      expect(ready?.agent_config?.bug_webhook_host).toBe('hooks.example.com')
      expect(JSON.stringify(ready)).not.toContain('secret-token-part')
    })
  })
})

describe('a Mac that is away, and a frame sent twice', () => {
  let relay: TestRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })
  const world = async (mac: boolean) => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const pinnedDevices = { [app.device.deviceId]: app.device.publicJwk }
    const bridge = mac ? await k.bridge({ pinnedDevices, autoReply: false, consume: 'manual' }).connect() : null
    return { relay, app, bridge }
  }
  const older = (app: FakeApp, from: object = { around_id: `m_${newUlid()}` }) =>
    app.sign({ ...mkFrame('history.request'), request_id: newUlid(), thread_id: 'general', limit: 50, ...from })

  const photo = async (app: FakeApp) => {
    const f = await app.sign({ ...mkFrame('media.fetch'), media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4V9' })
    app.send(f)
    return f
  }

  it('a job, a Stop and an old photo say at once that the Mac is offline, older messages too, and nothing waits for it', async () => {
    const { relay: r, app } = await world(false)
    for (const f of [
      await app.controlSchedule('pause_all', null),
      await app.sendSessionControl('general', { action: 'stop', turn_id: 't1' }),
      await app.sendAgentRecover('restart'),
      await photo(app),
    ])
      expect((await app.expectFrame('error', (e) => e.ref === f.id)).code, f.type).toBe('mac_offline')
    for (const f of [await older(app), await older(app, { before_seq: 5 })]) {
      app.send(f)
      const page = await app.expectFrame('history.page', (p) => p.request_id === f.request_id)
      expect(page.unavailable).toBe('mac_offline')
    }
    expect(r.runtime.store.outboxDepth()).toBe(0)
  })

  it('a Stop, a job control and a settings change sent twice reach the Mac once, with no error', async () => {
    const { relay: r, app } = await world(false)
    const bridge = await silentBridge(r, r.bridgeKey)
    const sent = [
      await app.sendSessionControl('general', { action: 'stop', turn_id: 't1' }),
      await app.controlSchedule('pause', 'daily-digest'),
      await app.sendConfigPatch(0, { theme: 'dark' }),
    ]
    for (const f of sent) app.send(f)
    app.send({ type: 'ping', nonce: 'handled' })
    await app.expectFrame('pong', (p) => p.nonce === 'handled', { direction: 'in' })
    await bridge.sync()
    expect(sent.map((f) => bridge.count(f.type, f.id))).toEqual([1, 1, 1])
    // the repeat is acked as the first was (a job control's own ack comes from the Mac, silent here)
    expect(sent.map((f) => app.rec.of('ack', 'in').filter((a) => a.ref === f.id).length)).toEqual([2, 1, 2])
    await bridge.close()
  })

  it("the Mac's refusal of a history request, even a late one, is never a message in the thread", async () => {
    const clock = fakeClock()
    relay = await startTestRelay({ clock })
    const app = await kit(relay).connectedApp()
    const bridge = await silentBridge(relay, relay.bridgeKey)
    const ask = async () => {
      const f = await app.sign({ ...(await older(app)), ts: clock.iso() })
      app.send(f)
      await bridge.reaches('history.request', f.id, 1)
      return f
    }
    const refuse = (ref: string) => bridge.send({ type: 'error', ref, code: 'sig_invalid', message: 'refused' })
    const [first, second] = [await ask(), await ask()]
    refuse(second.id)
    await app.expectFrame('error', (e) => e.ref === second.id)
    await advance(clock, 3 * 60_000)
    await ask() // the first one's route is forgotten by now
    refuse(first.id)
    await bridge.sync()
    expect(relay.runtime.store.maxSeq()).toBe(0)
    await bridge.close()
  })

  it("the Mac's answer to a restart is kept for the apps, once", async () => {
    const f = createFakeServices()
    register(f.services)
    const type = 'agent.recover.result'
    const res = { ...mkFrame(type), control_id: newUlid(), ok: false, text: 'Not now.', at: new Date().toISOString() }
    await f.bus.injectBridgeFrame(res)
    await f.bus.injectBridgeFrame(res)
    expect(f.bus.toAppsLog.filter((x) => x.frame.type === type).map((x) => x.opts)).toEqual([{ durable: true }])
  })

  it("a thread's / list goes to an app that said it can read it, now or later, and to no other", async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const reads = await k.connectedApp({ features: [SESSION_THREAD_COMMANDS_FEATURE] })
    const older = await k.connectedApp()
    const bridge = await silentBridge(relay, relay.bridgeKey)
    const inventory = {
      commands: [],
      models: [],
      efforts: [],
      mcp_servers: [],
      plugins: [],
      at: new Date().toISOString(),
    }
    bridge.send({ type: 'session.thread_inventory', thread_id: 'general', inventory })
    await reads.expectFrame('session.thread_inventory', (f) => f.thread_id === 'general')
    await sleep(t(60))
    expect(older.rec.of('session.thread_inventory', 'in')).toHaveLength(0)
    const later = await k.connectedApp({ features: [SESSION_THREAD_COMMANDS_FEATURE] })
    await later.expectFrame('session.thread_inventory', (f) => f.thread_id === 'general')
    await bridge.close()
  })
})
