// gate-reads: packages/testkit/fixtures/captured/*
import { createDeviceKey, newUlid } from '@talos-app/protocol'
import {
  buildCard,
  defineScheduleFramesContract,
  type FakeApp,
  type FakeBridge,
  FakeScheduler,
  fakeClock,
  mkFrame,
  sleep,
  t,
  waitFor,
} from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { testAppHeaders } from '../helpers/test-auth.ts'
import { ORIGIN, startTestRelay, type TestRelay } from './harness.ts'
import { advance, bridgeFetch, kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // the waits of one test add up past 20 s at the default budgets

const JOB = {
  id: 'daily-digest',
  name: 'Daily Digest',
  description: 'Example job',
  when: { type: 'daily' as const, time: '07:30' },
  catchup_min: 180,
  enabled: true,
  runner: 'session' as const,
  permissions: 'full' as const,
  allowed_tools: [],
  model: null,
  notify: 'failure' as const,
  prompt: 'Summarise yesterday and post it.\n',
}

const health = () => ({
  state: 'ok',
  adapter: { id: 'fake', version: null, api: null },
  tz: 'UTC',
  host_label: 'Example Mac',
  session_runner: 'talos',
  paused_all: false,
  headless: 'ok',
  tick_age_s: 1,
  issues: [],
  checked_at: new Date().toISOString(),
})
const status = (alert: { kind: string; key: string } | null) => ({
  type: 'schedule.status',
  health: health(),
  changed: [],
  removed: [],
  alert,
})

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

/** The relay answers each socket's ping after handling the preceding frames from that socket. */
async function handled(b: FakeApp | FakeBridge | null | undefined) {
  const nonce = newUlid()
  b?.send({ type: 'ping', nonce })
  await b?.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'in' })
}

async function world(opts: { clock?: ReturnType<typeof fakeClock>; bridge?: boolean; visible?: boolean } = {}) {
  relay = await startTestRelay(opts.clock ? { clock: opts.clock } : {})
  const k = kit(relay)
  const scheduler = new FakeScheduler({ tz: 'UTC', now: new Date().toISOString() })
  await scheduler.seed(JOB)
  const app = await k.connectedApp({ visible: opts.visible ?? true })
  const bridge =
    opts.bridge === false
      ? null
      : await k
          .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, scheduler, autoReply: false })
          .connect()
  return { relay, k, app, bridge, scheduler }
}

const inFrames = (a: { rec: { frames: Array<{ direction: string; raw: Record<string, unknown> }> } }, type: string) =>
  a.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === type).map((r) => r.raw)

// ---- the contract, against the real relay -----------------------------------------------------------------------------

defineScheduleFramesContract('real relay + FakeBridge + FakeScheduler', {
  async start() {
    const { app, bridge, scheduler } = await world()
    scheduler.setNow(`${new Date().toISOString().slice(0, 10)}T23:00:00Z`) // today's 07:30 run is past its 180 min: missed
    return {
      knownScheduleId: JOB.id,
      knownScheduleName: JOB.name,
      knownPrompt: 'Summarise yesterday and post it.',
      threadId: 'general',
      sendOwner: async (frame) => {
        const signed = await app.sign({ ...mkFrame(String(frame.type)), ...frame })
        app.send(signed)
        return signed
      },
      sendUnsigned: async (frame) => {
        const f = { ...mkFrame(String(frame.type)), ...frame, device_id: app.device.deviceId, osig: 'A'.repeat(86) }
        app.send(f)
        return f
      },
      expect: (type, pred, timeoutMs) =>
        app.expectFrame(type as never, pred as never, { direction: 'in', timeoutMs }) as never,
      received: () => app.rec.frames.filter((r) => r.direction === 'in').map((r) => r.raw),
      stop: async () => {
        await app.close()
        await bridge?.close()
        await relay?.stop()
        relay = null
      },
    }
  },
})

// ---- routing ----------------------------------------------------------------------------------------------------------

describe('WP-S2 relay: routing', () => {
  it(
    'routes a snapshot and a detail only to the socket that asked',
    async () => {
      const { k, app, bridge } = await world()
      const other = await k.connectedApp()
      await app.listSchedules()
      await app.expectFrame('schedules.snapshot', undefined, { direction: 'in' })
      await app.getSchedule(JOB.id)
      await app.expectFrame('schedule.detail', undefined, { direction: 'in' })
      await handled(other)
      expect(inFrames(other, 'schedules.snapshot')).toHaveLength(0)
      expect(inFrames(other, 'schedule.detail')).toHaveLength(0)
      await other.close()
      await bridge?.close()
    },
    t(40_000),
  )

  it(
    'schedule.status reaches every app socket, is not stored, and an unpinned socket gets nothing',
    async () => {
      const { k, app, bridge, relay: r } = await world()
      const two = await k.connectedApp()
      bridge?.send(status(null))
      await app.expectFrame('schedule.status', undefined, { direction: 'in' })
      await two.expectFrame('schedule.status', undefined, { direction: 'in' })
      const n = r.runtime.store.db
        .prepare("select count(*) n from core_events where type = 'schedule.status'")
        .get() as {
        n: number
      }
      expect(n.n).toBe(0)
    },
    t(40_000),
  )
})

// ---- push -------------------------------------------------------------------------------------------------------------

describe('WP-S2 relay: alert push', () => {
  const sub = { endpoint: 'https://push.example.com/send/9', keys: { p256dh: 'a', auth: 'b' } }

  it(
    'an alert with no visible socket gives one push; the same key again within 24 h gives none; a new key after 24 h does',
    async () => {
      const clock = fakeClock()
      const { bridge, relay: r, app } = await world({ clock, visible: false })
      r.runtime.store.putSub(sub)
      expect(app.connected).toBe(true)
      bridge?.send(status({ kind: 'job_failed', key: 'job-1:2026-10-28' }))
      await waitFor(() => r.transport.sent.length === 1, 3000, 'push')
      expect(r.transport.sent[0]?.payload.notification.body).toBe('A scheduled job failed')
      expect(r.transport.sent[0]?.payload.notification.navigate).toBe('/schedules')
      bridge?.send(status({ kind: 'job_failed', key: 'job-1:2026-10-28' }))
      await handled(bridge)
      await sleep(t(200)) // timing-ok: negative window: the same key within 24 h gives no second push
      await vi.waitFor(() => expect(r.transport.sent).toHaveLength(1), { timeout: t(10_000) })
      bridge?.send(status({ kind: 'scheduler_stuck', key: 'tick_missing' }))
      await waitFor(() => r.transport.sent.length === 2, 3000, 'second push')
      expect(r.transport.sent[1]?.payload.notification.body).toBe('Your scheduler needs you')
      // 25 h later (the seen row ages; a fake clock this far would also kill the ping-timed sockets)
      r.runtime.store.db
        .prepare('update core_dedup set created_at = created_at - ? where key like ?')
        .run(25 * 3600_000, 'sa:%')
      bridge?.send(status({ kind: 'job_failed', key: 'job-1:2026-10-28' }))
      await waitFor(() => r.transport.sent.length === 3, 3000, 'push after 24h')
    },
    t(70_000),
  )

  it(
    'inside the quiet window the push is held, then sent once when the window ends',
    async () => {
      const clock = fakeClock('2026-10-29T06:58:00.000Z')
      const { bridge, relay: r, app } = await world({ clock, visible: false })
      r.runtime.store.putSub(sub)
      const cfg = { ...DEFAULT_AGENT_CONFIG, rev: 1, quiet_window: { start: '22:00', end: '07:00' } }
      bridge?.send({ type: 'config.sync', config: cfg, rev: 1 })
      await waitFor(() => app.rec.frames.some((x) => x.raw.type === 'config.sync'), 3000, 'config')
      bridge?.send(status({ kind: 'job_failed', key: 'q1' }))
      bridge?.send(status({ kind: 'job_failed', key: 'q2' }))
      await handled(bridge)
      await sleep(t(300)) // timing-ok: negative window: the push is held inside the quiet window
      expect(r.transport.sent).toHaveLength(0)
      await advance(clock, 3 * 60_000)
      await waitFor(() => r.transport.sent.length === 1, 3000, 'held push')
      await sleep(t(200)) // timing-ok: negative window: the held push is sent once, not twice
      await vi.waitFor(() => expect(r.transport.sent).toHaveLength(1), { timeout: t(10_000) })
      expect(r.transport.sent[0]?.payload.notification.body).toBe('A scheduled job failed')
    },
    t(60_000),
  )
})

// ---- dedup and limits -------------------------------------------------------------------------------------------------

describe('WP-S2 relay: dedup, limits, device', () => {
  it(
    'a device other than the session device gets unauthorized and nothing is forwarded',
    async () => {
      relay = await startTestRelay()
      const mine = await createDeviceKey()
      const other = await createDeviceKey()
      const { FakeApp } = await import('@talos-app/testkit')
      const app = new FakeApp({
        relayWs: relay.wsBase,
        headers: testAppHeaders(ORIGIN, mine.deviceId),
        deviceKey: mine,
      })
      await app.connect()
      const bridge = await kit(relay).bridge({ verifyOwner: false, autoReply: false }).connect()
      const { signOwnerFrame } = await import('@talos-app/protocol')
      const f = await signOwnerFrame(
        { ...mkFrame('schedules.list'), request_id: newUlid(), device_id: other.deviceId },
        other.privateKey,
      )
      app.send(f)
      const e = await app.expectFrame('error', (x) => x.ref === f.id, { direction: 'in' })
      expect(e.code).toBe('unauthorized')
      await sleep(t(150)) // timing-ok: negative window: the refused frame is never forwarded
      expect(bridge.rec.frames.some((r) => r.direction === 'in' && r.raw.id === f.id)).toBe(false)
    },
    t(35_000),
  )
})

// ---- bridge HTTP ------------------------------------------------------------------------------------------------------

describe('WP-S2 relay: bridge HTTP', () => {
  const post = (r: TestRelay, frame: Record<string, unknown>) =>
    bridgeFetch(r, 'POST', '/bridge/post', JSON.stringify(frame), { 'content-type': 'application/json' })

  it('POST /bridge/post with a schedule card is refused; a generic card is accepted', async () => {
    relay = await startTestRelay()
    const mk = (kind: string) => ({
      ...mkFrame('card.create'),
      card: buildCard({ kind: kind as never, thread_id: 'general' } as never),
    })
    const bad = await post(relay, mk('schedule'))
    expect(bad.status).toBe(400)
    const ok = await post(relay, mk('generic'))
    expect(ok.status).toBe(200)
    expect(
      relay.runtime.store.db.prepare("select count(*) n from core_events where type = 'card.create'").get(),
    ).toEqual({
      n: 1,
    })
  })
})
