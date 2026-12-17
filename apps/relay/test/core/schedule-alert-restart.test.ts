// A scheduler failure alert held through quiet hours survives a relay restart on the same data directory.
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CONFIG } from '../../src/core/default-config.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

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

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

it('delivers a held schedule failure after reopening the relay volume', async () => {
  const clock = fakeClock('2026-10-28T23:00:00.000Z')
  const r = await startTestRelay({ clock })
  relay = r
  r.runtime.store.putSub({ endpoint: 'https://push.example.com/send/9', keys: { p256dh: 'a', auth: 'b' } })
  const bridge = await kit(r).bridge({ autoReply: false }).connect()
  bridge.send({
    type: 'config.sync',
    rev: 1,
    config: { ...DEFAULT_AGENT_CONFIG, rev: 1, timezone: 'UTC', quiet_window: { start: '22:00', end: '07:00' } },
  })
  await waitFor(() => r.runtime.hub.agentConfig()?.rev === 1, 3000, 'config applied')
  const key = 'job-1:2026-10-28'
  bridge.send({
    type: 'schedule.status',
    health: health(),
    changed: [],
    removed: [],
    alert: { kind: 'job_failed', key },
  })
  await waitFor(() => r.runtime.store.seenAt(`sa:job_failed:${key}`) !== undefined, 3000, 'failure recorded')
  const failures = (x: TestRelay) =>
    x.transport.sent.filter((p) => p.payload.notification.body === 'A scheduled job failed')
  expect(failures(r)).toHaveLength(0)
  await bridge.close()
  await r.stopKeepData()
  const next = await startTestRelay({ clock, dir: r.dir, bridgeKey: r.bridgeKey })
  relay = next
  await advance(clock, 8 * 3_600_000 + 5 * 60_000, 120_000)
  expect(failures(next)).toHaveLength(1)
})
