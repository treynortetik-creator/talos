// HB5: the real relay passes heartbeat.test / heartbeat.test_result the way it passes the schedule frames (docs/SCHEDULES.md S4):
// same owner check, nothing stored, answer routed to the asking socket only, mac_offline at once, rate limited. The results
// are the committed fixtures in packages/testkit/fixtures/heartbeat-frames.
import { readFileSync } from 'node:fs'
import { newUlid, parseHeartbeatTestResult } from '@talos-app/protocol'
import { type FakeApp, type FakeBridge, type fakeClock, mkFrame, sleep, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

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

  it('answers mac_offline at once with no bridge', async () => {
    const { app } = await world({ bridge: false })
    const f = await app.testHeartbeat(CONFIG)
    const e = await app.expectFrame('error', (x) => x.ref === f.id, { direction: 'in', timeoutMs: 2000 })
    expect(e.code).toBe('mac_offline')
  })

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
    'the same frame sent twice is acked twice and runs once',
    async () => {
      const { app, bridge } = await world()
      const f = await app.testHeartbeat(CONFIG)
      await app.expectFrame('heartbeat.test_result', (x) => x.request_id === rid(f), { direction: 'in' })
      app.send(f)
      await handled(app) // the relay has handled the second send
      await handled(bridge as FakeBridge)
      await sleep(t(200)) // timing-ok: negative window, from the second send handled and the Mac's socket flushed: it ran once
      expect(bridge?.rec.frames.filter((r) => r.direction === 'in' && r.raw.id === f.id)).toHaveLength(1)
    },
    t(50_000),
  )

  it(
    'R2-1: the old socket is half-open (never closed), the SAME device reconnects and re-asks: the result goes to the new socket, the old one gets none, and the Mac is asked once',
    async () => {
      const { k, app, bridge } = await world({ delayMs: t(600) }) // a fake Mac's answer delay, on the real clock: scaled
      const f = await app.testHeartbeat(CONFIG)
      await app.expectFrame('ack', (x) => x.ref === f.id, { direction: 'in' })
      // no app.close(): the phone changed networks and the relay still sees the old socket as live
      const again = await k.connectedApp({ deviceKey: app.device })
      const g = await again.testHeartbeat(CONFIG, { requestId: rid(f) })
      await again.expectFrame('ack', (x) => x.ref === g.id, { direction: 'in' })
      await again.expectFrame('heartbeat.test_result', (x) => x.request_id === rid(f), {
        direction: 'in',
        timeoutMs: 5000,
      })
      await handled(app) // nothing more for the old socket, and the new one's frames are all in
      await handled(again)
      await sleep(t(150)) // timing-ok: negative window, from the result delivered to the new socket: the old one got none, no error
      expect(inFrames(again, 'error').filter((e) => e.ref === g.id)).toEqual([])
      expect(inFrames(app, 'heartbeat.test_result')).toHaveLength(0)
      expect(bridge?.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'heartbeat.test')).toHaveLength(1)
    },
    t(80_000),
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
      expect(bridge?.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === 'heartbeat.test')).toHaveLength(1)
    },
    t(60_000),
  )
})
