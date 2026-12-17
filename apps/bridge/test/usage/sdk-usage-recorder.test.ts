// An SDK thread's usage: its `rate_limit_event` messages and its `get_usage` probe become the SAME `workers/<thread>/usage.json` a pane's
// status-line recorder writes, so the usage pool, the governor and the phone meter read an SDK thread as they read a pane. These run the
// real recorder, the real file readers, the real pool and the real governor in a temp home; only the SDK's query is faked.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DedicatedConfig,
  GOVERNOR_READING_MAX_AGE_MS,
  limitIdOfKind,
  readingsFromUsageFile,
  SessionState,
  USAGE_AS_OF_FEATURE,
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

  test('a restarted bridge keeps the windows the file holds for the same session; another session’s file is not kept', () => {
    const x = rig()
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.5), null)
    x.make().onMessage('trip', SID, rateEvent('seven_day', 0.2), null)
    expect(Object.keys(x.file().rate_limits).sort()).toEqual(['five_hour', 'seven_day'])
    const other = '11111111-2222-4333-8444-555555555555'
    x.make().onMessage('trip', other, rateEvent('seven_day', 0.3, other), null)
    expect(Object.keys(x.file().rate_limits)).toEqual(['seven_day'])
    expect(x.file().session_id).toBe(other)
  })

  test('a message with no figure, an unnamed overage bucket and an unknown type write nothing', () => {
    const x = rig()
    x.rec.onMessage(
      'trip',
      SID,
      { type: 'rate_limit_event', session_id: SID, rate_limit_info: { status: 'allowed' } },
      null,
    )
    x.rec.onMessage('trip', SID, rateEvent('seven_day_overage_included', 0.4), null)
    x.rec.onMessage('trip', SID, rateEvent('overage', 0.4), null)
    x.rec.onMessage('trip', SID, { type: 'rate_limit_event', session_id: SID }, null)
    x.rec.onMessage('trip', SID, { type: 'assistant', session_id: SID }, null)
    expect(existsSync(workerUsagePath(x.home, 'trip'))).toBe(false)
  })

  test('a thread id that is not a thread id writes nothing, inside or outside the home', () => {
    const x = rig()
    x.rec.onMessage('../escape', SID, rateEvent('five_hour', 0.5), null)
    x.rec.onMessage('', SID, rateEvent('five_hour', 0.5), null)
    expect(existsSync(join(x.home, '..', 'escape'))).toBe(false)
    expect(existsSync(join(x.home, 'workers'))).toBe(false)
  })

  test('a write that fails is told once and never throws into the session', () => {
    const x = rig()
    mkdirSync(join(x.home, 'workers'), { recursive: true })
    writeFileSync(join(x.home, 'workers', 'trip'), 'a file where the thread’s folder should be')
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.5), null)
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.6), null)
    expect(x.audits.filter(([e]) => e === 'sdk_usage_write_failed')).toHaveLength(1)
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

  test('the company spend in US dollars keeps its dollars on the spend_limit window; another currency keeps only the percent', async () => {
    const spend = (currency: string) => ({
      rate_limits_available: true,
      rate_limits: {
        five_hour: null,
        seven_day: null,
        spend: {
          enabled: true,
          used: { amount_minor: 4_631, currency, exponent: 2 },
          limit: { amount_minor: 50_000, currency, exponent: 2 },
        },
      },
    })
    const usd = rig()
    usd.rec.onMessage(
      'trip',
      SID,
      initMsg(),
      probeQuery(async () => spend('USD')),
    )
    await flush()
    expect(usd.file().rate_limits.spend_limit).toMatchObject({ used_usd: 46.31, limit_usd: 500, period: 'monthly' })
    const eur = rig()
    eur.rec.onMessage(
      'trip',
      SID,
      initMsg(),
      probeQuery(async () => spend('EUR')),
    )
    await flush()
    expect(eur.file().rate_limits.spend_limit.used_percentage).toBeCloseTo(9.262, 6)
    expect(eur.file().rate_limits.spend_limit.used_usd).toBeUndefined()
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

  test('a probe that fails, hangs, or does not exist is told, and the events still record', async () => {
    const x = rig()
    x.rec.onMessage(
      'a',
      SID,
      initMsg(),
      probeQuery(async () => Promise.reject(new Error('control request failed'))),
    )
    x.rec.onMessage(
      'b',
      SID,
      initMsg(),
      probeQuery(() => new Promise(() => {})),
    )
    x.rec.onMessage('c', SID, initMsg(), {} as unknown as SdkQuery)
    x.rec.onMessage('d', SID, initMsg(), null)
    await flush()
    x.clock.advance(20_000)
    await flush()
    const told = x.audits.filter(([e]) => e === 'sdk_usage_probe_failed').map(([, f]) => `${f?.thread}:${f?.why}`)
    expect(told).toEqual([
      'c:this SDK offers no usage probe',
      'd:this SDK offers no usage probe',
      'a:control request failed',
      'b:the usage probe timed out',
    ])
    x.rec.onMessage('a', SID, rateEvent('seven_day', 0.2), null)
    expect(Object.keys(x.file('a').rate_limits)).toEqual(['seven_day'])
  })

  test('an account without plan limits (an API key) gets the probe told and writes no file', async () => {
    const x = rig()
    x.rec.onMessage(
      'trip',
      SID,
      initMsg(),
      probeQuery(async () => ({ rate_limits_available: false, rate_limits: null })),
    )
    await flush()
    expect(existsSync(workerUsagePath(x.home, 'trip'))).toBe(false)
    expect(x.audits.map(([e, f]) => `${e}:${f?.why}`)).toEqual([
      'sdk_usage_probe_failed:no plan limits on this account',
    ])
  })
})

describe('the pool, the phone meter and the governor read an SDK thread as they read a pane', () => {
  test('the phone meter shows the SDK reading after one event; `source` never leaves the bridge, whatever the relay lists', () => {
    const x = rig()
    x.rec.onMessage('trip', SID, rateEvent('seven_day', 0.42), null)
    const pool = new UsagePool()
    pool.readThreads(x.home, workers('trip', SID), x.clock.now())
    const main = SessionState.parse({
      session_id: 'main-1',
      source: 'mod',
      capabilities: [],
      at: new Date(x.clock.now()).toISOString(),
    })
    // the pool itself knows the reading is an SDK thread's
    expect(pool.readings(main, x.clock.now())[0]).toMatchObject({ kind: 'seven_day', source: 'sdk' })
    pool.setRelayFeatures([USAGE_AS_OF_FEATURE, 'usage-source/1'])
    const shown = pool.forApp(main, x.clock.now()).rate_limits
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ kind: 'seven_day', resets_at: new Date(RESET_S * 1000).toISOString() })
    expect(shown[0]).not.toHaveProperty('source')
    expect(shown[0]?.percent).toBeCloseTo(42, 6)
    expect(shown[0]?.as_of).toBeDefined()
    // an older relay and app: no `source` either (their strict schema would refuse the whole state)
    pool.setRelayFeatures([USAGE_AS_OF_FEATURE])
    const old = pool.forApp(main, x.clock.now())
    expect(JSON.stringify(old)).not.toContain('source":"sdk')
    expect(old.rate_limits[0]).toMatchObject({ kind: 'seven_day' })
  })

  test('the governor holds an SDK start at the same thresholds as a pane, from the same defaults', () => {
    const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim()
    const settings = DedicatedConfig.parse({}) // thread-sessions.ts GOVERNOR_DEFAULTS: 80 / 85 / 95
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

describe('each window keeps the time it was reported', () => {
  const HOUR = 3_600_000
  /** The file's modification time follows the test's clock (a real write is stamped with the real one). */
  const touch = (x: ReturnType<typeof rig>, thread = 'trip') => {
    const t = x.clock.now() / 1000
    utimesSync(workerUsagePath(x.home, thread), t, t)
  }
  const main = (x: ReturnType<typeof rig>, percent: number, busy = true) =>
    SessionState.parse({
      session_id: 'main-1',
      source: 'mod',
      capabilities: [],
      busy,
      at: new Date(x.clock.now()).toISOString(),
      rate_limits: [{ kind: 'seven_day', percent, resets_at: new Date(RESET_S * 1000).toISOString() }],
    })

  test('a five_hour-only event does not make the weekly reading new: Main’s newer 90 wins and the governor pauses', () => {
    const x = rig()
    const settings = DedicatedConfig.parse({}) // weekly pauses at 85
    const pool = new UsagePool()
    const decide = () =>
      governor(
        settings,
        { rate_limits: pool.readings(main(x, 90, false), x.clock.now(), { maxAgeMs: GOVERNOR_READING_MAX_AGE_MS }) },
        x.clock.now(),
      ).state
    // 09:00 the thread reads the weekly window at 84
    x.rec.onMessage('trip', SID, rateEvent('seven_day', 0.84), null)
    touch(x)
    x.clock.advance(HOUR)
    // 10:00 Main pushes 90
    expect(pool.readings(main(x, 90), x.clock.now())[0]).toMatchObject({ kind: 'seven_day', percent: 90 })
    pool.readings(main(x, 90, false), x.clock.now()) // Main goes idle: its reading keeps the 10:00 time
    x.clock.advance(5 * 60_000)
    // 10:05 an event with only the five-hour window
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.3), null)
    touch(x)
    pool.readThreads(x.home, workers('trip', SID), x.clock.now())
    const weekly = pool.readings(main(x, 90, false), x.clock.now()).find((r) => r.kind === 'seven_day')
    expect(weekly?.percent).toBe(90)
    expect(decide()).toBe('paused')
  })

  test('a partial event leaves the other windows’ times as they were, and moves only its own', () => {
    const x = rig()
    x.rec.onMessage('trip', SID, rateEvent('seven_day', 0.2), null)
    const first = x.clock.now() / 1000
    x.clock.advance(HOUR)
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.5), null)
    expect(x.file().rate_limits.seven_day.at).toBe(first)
    expect(x.file().rate_limits.five_hour.at).toBe(x.clock.now() / 1000)
    // the same after a restart of the bridge: the window's own time comes back from the file, not the file's time
    x.clock.advance(HOUR)
    x.make().onMessage('trip', SID, rateEvent('five_hour', 0.6), null)
    expect(x.file().rate_limits.seven_day.at).toBe(first)
  })

  test('sdk -> cli -> sdk: the new query asks the probe again, and an old window is not brought back as fresh', async () => {
    const x = rig()
    const q1 = probeQuery(async () => ({
      rate_limits_available: true,
      rate_limits: { seven_day: { utilization: 84, resets_at: '2096-01-08T00:00:00Z' } },
    }))
    x.rec.onMessage('trip', SID, initMsg(), q1)
    await flush()
    expect(q1.asked).toBe(1)
    const probedAt = x.clock.now() / 1000
    touch(x)
    // two hours on a pane held the thread; the same session resumes in a new query whose probe fails
    x.clock.advance(2 * HOUR)
    const q2 = probeQuery(async () => {
      throw new Error('no probe now')
    })
    x.rec.onMessage('trip', SID, initMsg(), q2)
    await flush()
    expect(q2.asked).toBe(1)
    x.rec.onMessage('trip', SID, rateEvent('five_hour', 0.4), q2)
    expect(x.file().rate_limits.seven_day.at).toBe(probedAt)
    expect(x.file().rate_limits.five_hour.at).toBe(x.clock.now() / 1000)
    // the real reader gives the old window its old time
    touch(x)
    const pool = new UsagePool()
    pool.readThreads(x.home, workers('trip', SID), x.clock.now())
    const asOf = (k: string) => pool.readings(undefined, x.clock.now()).find((r) => r.kind === k)?.as_of
    expect(asOf('seven_day')).toBe(new Date(probedAt * 1000).toISOString())
    expect(asOf('five_hour')).toBe(new Date(x.clock.now()).toISOString())
  })

  test('a pane’s file, which never has a per-window time, reads as it always did', () => {
    const x = rig()
    const p = workerUsagePath(x.home, 'trip')
    mkdirSync(join(p, '..'), { recursive: true })
    const at = x.clock.now() / 1000
    writeFileSync(
      p,
      JSON.stringify({
        v: 1,
        session_id: SID,
        at,
        rate_limits: { seven_day: { used_percentage: 41, resets_at: RESET_S }, five_hour: { used_percentage: 7 } },
      }),
    )
    utimesSync(p, at, at)
    const r = readingsFromUsageFile(JSON.parse(readFileSync(p, 'utf8')), { sessionId: SID, nowMs: x.clock.now() })
    const iso = new Date(x.clock.now()).toISOString()
    expect(r).toEqual({
      ok: true,
      readings: [
        { kind: 'seven_day', percent: 41, resets_at: new Date(RESET_S * 1000).toISOString(), as_of: iso },
        { kind: 'five_hour', percent: 7, as_of: iso },
      ],
    })
  })
})

describe('HUNT: a restarted bridge resuming the same session', () => {
  test('the new probe replaces a weekly figure left in the file from before the restart, even when an event for another window arrives first', async () => {
    const x = rig()
    // yesterday's bridge recorded weekly at 20%
    x.rec.onMessage('trip', SID, rateEvent('seven_day', 0.2), null)
    x.clock.advance(20 * 3600_000)
    // the bridge restarts; the same session resumes: init asks the probe, a five_hour event comes back before it answers
    const fresh = x.make()
    let release: (v: unknown) => void = () => {}
    const q = probeQuery(() => new Promise((r) => (release = r)))
    fresh.onMessage('trip', SID, initMsg(), q)
    x.clock.advance(500)
    fresh.onMessage('trip', SID, rateEvent('five_hour', 0.3), null)
    release({
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 30, resets_at: '2096-01-02T03:04:05Z' },
        seven_day: { utilization: 85, resets_at: '2096-01-08T00:00:00Z' },
      },
    })
    await flush()
    // the probe is the only figure for the weekly window since the restart: 85%, not the 20% from 20 hours ago
    expect(x.file().rate_limits.seven_day.used_percentage).toBe(85)
  })
})
