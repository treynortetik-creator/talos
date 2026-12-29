// An SDK thread's usage: its `rate_limit_event` messages and its `get_usage` probe become the SAME `workers/<thread>/usage.json` a pane's
// status-line recorder writes, so the usage pool, the governor and the phone meter read an SDK thread as they read a pane. These run the
// real recorder, the real file readers, the real pool and the real governor in a temp home; only the SDK's query is faked.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerUsagePath } from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import type { SdkMessage, SdkQuery } from '../../src/sdk-thread/port.ts'
import { SdkUsageRecorder } from '../../src/usage/sdk-usage-recorder.ts'

const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
// far ahead of any clock a test reads, so no window has "reset"
const RESET_S = 4_000_000_000
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}
const rateEvent = (type: string, utilization: number, sid = SID): SdkMessage => ({
  type: 'rate_limit_event',
  session_id: sid,
  rate_limit_info: { status: 'allowed', rateLimitType: type, utilization, resetsAt: RESET_S },
})
const initMsg = (sid = SID): SdkMessage => ({ type: 'system', subtype: 'init', session_id: sid })

/** The SDK's query as far as the recorder uses it: only the probe. */
const probeQuery = (answer: () => Promise<unknown>) =>
  ({ usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: answer }) as unknown as SdkQuery

function rig() {
  const home = mkdtempSync(join(tmpdir(), 'sdk-usage-'))
  dirs.push(home)
  // the clock reads real time: the pane recorder it is compared with stamps its file with the real clock
  const clock = fakeClock(new Date().toISOString())
  const rec = new SdkUsageRecorder({ home, clock, audit: () => {} })
  const file = (thread = 'trip') => JSON.parse(readFileSync(workerUsagePath(home, thread), 'utf8'))
  return { clock, rec, file }
}

describe('rate_limit_event -> usage.json', () => {
  test('one window per event updates only that kind: the other windows stay, a later figure replaces its own', () => {
    const x = rig()
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.5), null)
    x.rec.onMessage('trip', SID, rateEvent('seven_day', 0.2), null)
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.6), null)
    const f = x.file()
    expect(f.rate_limits.five_hour.used_percentage).toBeCloseTo(60, 6)
    expect(f.rate_limits.seven_day.used_percentage).toBeCloseTo(20, 6)
  })
})

describe('the get_usage probe at a session’s start', () => {
  const answer = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 54, resets_at: '2096-01-02T03:04:05Z' },
      seven_day: { utilization: 18.4, resets_at: '2096-01-08T00:00:00Z' },
      model_scoped: [{ display_name: 'Fable', utilization: 73, resets_at: '2096-01-08T00:00:00Z' }],
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
    },
  }

  test('an event that arrives while the probe is out is newer than the probe: the late probe does not lower it, and adds the windows it knows', async () => {
    const x = rig()
    let release: (v: unknown) => void = () => {}
    const q = probeQuery(() => new Promise((r) => (release = r)))
    x.rec.onMessage('trip', SID, initMsg(), q)
    x.clock.advance(1_000)
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.9), null)
    release(answer)
    await flush()
    const f = x.file()
    expect(f.rate_limits.five_hour.used_percentage).toBeCloseTo(90, 6)
    expect(f.rate_limits.seven_day.used_percentage).toBe(18.4)
    expect(f.rate_limits.seven_day_fable.used_percentage).toBe(73)
  })
})
