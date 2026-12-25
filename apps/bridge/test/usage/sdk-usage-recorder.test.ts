// An SDK thread's usage: its `rate_limit_event` messages and its `get_usage` probe become the SAME `workers/<thread>/usage.json` a pane's
// status-line recorder writes, so the usage pool, the governor and the phone meter read an SDK thread as they read a pane. These run the
// real recorder, the real file readers, the real pool and the real governor in a temp home; only the SDK's query is faked.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DedicatedConfig,
  GOVERNOR_READING_MAX_AGE_MS,
  limitIdOfKind,
  readingsFromUsageFile,
  usageRecorderCommand,
  type WorkersFileT,
  workerUsagePath,
} from '@talos-app/protocol'
import { fakeClock } from '@talos-app/testkit'
import { governor } from '../../src/router/governor.ts'
import { UsagePool } from '../../src/router/usage-pool.ts'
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
const workers = (thread: string, sid: string): WorkersFileT =>
  ({
    v: 1,
    supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
    unavailable: [],
    threads: { [thread]: { state: 'live', session_id: sid, tmux: 't', pane_pid: 0, cwd: '/home/alex/x', error: null } },
  }) as unknown as WorkersFileT

/** The SDK's query as far as the recorder uses it: only the probe. */
const probeQuery = (answer: () => Promise<unknown>): SdkQuery & { asked: number } => {
  const q = {
    asked: 0,
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET() {
      q.asked++
      return answer()
    },
  }
  return q as unknown as SdkQuery & { asked: number }
}

function rig() {
  const home = mkdtempSync(join(tmpdir(), 'sdk-usage-'))
  dirs.push(home)
  // the clock reads real time: the pane recorder it is compared with stamps its file with the real clock
  const clock = fakeClock(new Date().toISOString())
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const make = () => new SdkUsageRecorder({ home, clock, audit: (e, f) => void audits.push([e, f]) })
  const file = (thread = 'trip') => JSON.parse(readFileSync(workerUsagePath(home, thread), 'utf8'))
  return { home, clock, audits, make, rec: make(), file }
}

describe('rate_limit_event -> usage.json', () => {
  test('one event writes its window in the pane recorder’s shape, marked source sdk; the real reader reads it', () => {
    const x = rig()
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.54), null)
    const f = x.file()
    expect(f).toMatchObject({
      v: 1,
      session_id: SID,
      source: 'sdk',
      rate_limits: { five_hour: { resets_at: RESET_S } },
    })
    expect(f.rate_limits.five_hour.used_percentage).toBeCloseTo(54, 6)
    expect(Object.keys(f.rate_limits)).toEqual(['five_hour'])
    const r = readingsFromUsageFile(f, { sessionId: SID, nowMs: x.clock.now() })
    expect(r.ok && r.readings).toEqual([
      expect.objectContaining({ kind: 'five_hour', source: 'sdk', resets_at: new Date(RESET_S * 1000).toISOString() }),
    ])
  })

  test('one window per event updates only that kind: the other windows stay, a later figure replaces its own', () => {
    const x = rig()
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.5), null)
    x.rec.onMessage('trip', SID, rateEvent('seven_day', 0.2), null)
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.6), null)
    const f = x.file()
    expect(Object.keys(f.rate_limits).sort()).toEqual(['five_hour', 'seven_day'])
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

  test('asks once, at init, and writes the session, weekly and model-scoped weekly windows', async () => {
    const x = rig()
    const q = probeQuery(async () => answer)
    x.rec.onMessage('trip', SID, initMsg(), q)
    x.rec.onMessage('trip', SID, initMsg(), q)
    await flush()
    expect(q.asked).toBe(1)
    const f = x.file()
    expect(f.source).toBe('sdk')
    expect(Object.keys(f.rate_limits).sort()).toEqual(['five_hour', 'seven_day', 'seven_day_fable'])
    expect(f.rate_limits.seven_day_fable.used_percentage).toBe(73)
    expect(f.rate_limits.five_hour.resets_at).toBe(Date.parse('2096-01-02T03:04:05Z') / 1000)
    // W0's ids for those kinds
    expect(['five_hour', 'seven_day', 'seven_day_fable'].map(limitIdOfKind)).toEqual([
      'session',
      'weekly',
      'weekly_fable',
    ])
  })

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

describe('the pool, the phone meter and the governor read an SDK thread as they read a pane', () => {
  test('the governor holds an SDK start at the same thresholds as a pane, from the same defaults', () => {
    const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim()
    const settings = DedicatedConfig.parse({ governor: { on: true } }) // thread-sessions.ts GOVERNOR_DEFAULTS: 80 / 85 / 95
    expect(settings.governor).toMatchObject({ five_hour: 80, weekly: 85, park_all: 95 })
    const stateAt = (kind: 'five_hour' | 'seven_day', pct: number) => {
      const state = (via: 'sdk' | 'pane') => {
        const x = rig()
        if (via === 'sdk') x.rec.onMessage('trip', SID, rateEvent(kind, pct / 100), null)
        else {
          const p = workerUsagePath(x.home, 'trip')
          mkdirSync(join(p, '..'), { recursive: true })
          const status = { session_id: SID, rate_limits: { [kind]: { used_percentage: pct, resets_at: RESET_S } } }
          const r = spawnSync('/bin/sh', ['-c', usageRecorderCommand(python, p)], {
            input: JSON.stringify(status),
            encoding: 'utf8',
          })
          expect(r.status).toBe(0)
        }
        const pool = new UsagePool()
        const now = Date.now()
        pool.readThreads(x.home, workers('trip', SID), now)
        return governor(
          settings,
          { rate_limits: pool.readings(undefined, now, { maxAgeMs: GOVERNOR_READING_MAX_AGE_MS }) },
          now,
        ).state
      }
      return { sdk: state('sdk'), pane: state('pane') }
    }
    const cases: Array<['five_hour' | 'seven_day', number, 'ok' | 'paused' | 'park_all']> = [
      ['five_hour', 79, 'ok'],
      ['five_hour', 80, 'paused'],
      ['five_hour', 95, 'park_all'],
      ['seven_day', 84, 'ok'],
      ['seven_day', 85, 'paused'],
      ['seven_day', 96, 'park_all'],
    ]
    for (const [kind, pct, want] of cases)
      expect([kind, pct, stateAt(kind, pct)]).toEqual([kind, pct, { sdk: want, pane: want }])
  })
})
