import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { workerUsagePath } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import type { SdkMessage, SdkQuery } from '../../src/sdk-thread/port.ts'
import { SdkUsageRecorder } from '../../src/usage/sdk-usage-recorder.ts'
import { testTempDir } from '../temp-dirs.ts'

const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
const rateEvent = (type: string, utilization: number): SdkMessage => ({
  type: 'rate_limit_event',
  session_id: SID,
  rate_limit_info: { status: 'allowed', rateLimitType: type, utilization, resetsAt: 4_000_000_000 },
})
const init: SdkMessage = { type: 'system', subtype: 'init', session_id: SID }

function rig() {
  const home = testTempDir('sdk-usage-')
  const clock = fakeClock(new Date().toISOString())
  const rec = new SdkUsageRecorder({ home, clock, audit: () => {} })
  const file = (thread = 'trip') => JSON.parse(readFileSync(workerUsagePath(home, thread), 'utf8'))
  return { clock, rec, file }
}

test('one window per event updates only that kind: the other windows stay, a later figure replaces its own', () => {
  const x = rig()
  x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.5), null)
  x.rec.onMessage('trip', SID, rateEvent('seven_day', 0.2), null)
  x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.6), null)
  const f = x.file()
  expect(f.rate_limits.five_hour.used_percentage).toBeCloseTo(60, 6)
  expect(f.rate_limits.seven_day.used_percentage).toBeCloseTo(20, 6)
})

test('a late usage probe fills missing windows only for a live session', async () => {
  const answer = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 54, resets_at: '2096-01-02T03:04:05Z' },
      seven_day: { utilization: 18.4, resets_at: '2096-01-08T00:00:00Z' },
      model_scoped: [{ display_name: 'Fable', utilization: 73, resets_at: '2096-01-08T00:00:00Z' }],
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
    },
  }

  const x = rig()
  const { promise, resolve } = Promise.withResolvers<unknown>()
  const q = { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => promise } as unknown as SdkQuery
  x.rec.onMessage('ended', SID, init, q)
  x.rec.release('ended')
  x.rec.onMessage('trip', SID, init, q)
  x.clock.advance(1_000)
  x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.9), null)
  resolve(answer)
  await Bun.sleep(0)
  expect(() => x.file('ended')).toThrow(/ENOENT/)
  const f = x.file()
  expect(f.rate_limits.five_hour.used_percentage).toBeCloseTo(90, 6)
  expect(f.rate_limits.seven_day.used_percentage).toBe(18.4)
  expect(f.rate_limits.seven_day_fable.used_percentage).toBe(73)
})
