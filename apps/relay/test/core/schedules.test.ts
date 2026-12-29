// gate-reads: packages/testkit/fixtures/captured/*
import { defineScheduleFramesContract, FakeScheduler, fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, handled, kit } from './helpers.ts'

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

async function world(opts: { clock?: ReturnType<typeof fakeClock>; visible?: boolean } = {}) {
  relay = await startTestRelay(opts.clock ? { clock: opts.clock } : {})
  const k = kit(relay)
  const scheduler = new FakeScheduler({ tz: 'UTC', now: new Date().toISOString() })
  await scheduler.seed(JOB)
  const app = await k.connectedApp({ visible: opts.visible ?? true })
  const bridge = await k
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
        await bridge.close()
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
      await bridge.close()
    },
    t(40_000),
  )

  it(
    'schedule.status reaches connected apps without entering history',
    async () => {
      const { k, app, bridge, relay: r } = await world()
      const two = await k.connectedApp()
      bridge.send(status(null))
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
    'inside the quiet window the push is held, then sent once when the window ends',
    async () => {
      const clock = fakeClock('2026-10-29T06:58:00.000Z')
      const { bridge, relay: r, app } = await world({ clock, visible: false })
      r.runtime.store.putSub(sub)
      const cfg = { ...DEFAULT_AGENT_CONFIG, rev: 1, quiet_window: { start: '22:00', end: '07:00' } }
      bridge.send({ type: 'config.sync', config: cfg, rev: 1 })
      await waitFor(() => app.rec.frames.some((x) => x.raw.type === 'config.sync'), 3000, 'config')
      bridge.send(status({ kind: 'job_failed', key: 'q1' }))
      bridge.send(status({ kind: 'job_failed', key: 'q2' }))
      await handled(bridge)
      expect(r.transport.sent).toHaveLength(0)
      await advance(clock, 3 * 60_000)
      await waitFor(() => r.transport.sent.length === 1, 3000, 'held push')
      await advance(clock, 20_000)
      expect(r.transport.sent).toHaveLength(1)
    },
    t(60_000),
  )
})
