// The company spend meter's schedule and its place in the usage pool (usage/spend-meter.ts, router/usage-pool.ts), with a fake clock
// and a run that the test finishes by hand: one run in flight at most, a jittered first run, every 30 minutes, a failure backs off,
// an app open asks again only when the reading is stale, a plain failure keeps the last reading while a changed plan clears it, and
// nothing of the account reaches a log line. Also: what the governor does with the kind, and the strip without usage-spend/1.
import { describe, expect, test } from 'bun:test'
import {
  DedicatedConfig,
  type RateLimitT,
  type SessionStateT,
  USAGE_AS_OF_FEATURE,
  USAGE_SPEND_FEATURE,
  type WorkersFileT,
} from '@talos-app/protocol'
import { governor } from '../src/router/governor.ts'
import { UsagePool } from '../src/router/usage-pool.ts'
import {
  SPEND_EVERY_MS,
  SPEND_OPEN_STALE_MS,
  SPEND_QUIET_MS,
  SPEND_START_MIN_MS,
  SPEND_START_SPAN_MS,
  SpendMeter,
} from '../src/usage/spend-meter.ts'
import type { UsageRun } from '../src/usage/spend-runner.ts'

const T0 = Date.parse('2026-12-01T12:00:00.000Z')
const MIN = 60_000

const good = (over: Record<string, unknown> = {}, used = 41_250): UsageRun => ({
  ok: true,
  answer: {
    subscription_type: 'enterprise',
    rate_limits: {
      extra_usage: {
        is_enabled: true,
        monthly_limit: 50_000,
        used_credits: used,
        utilization: 1,
        currency: 'USD',
        ...over,
      },
    },
  },
})

function rig(random = 0) {
  const clock = { t: T0 }
  const link = { up: true }
  const logs: { msg: string; fields?: Record<string, unknown> }[] = []
  const queue: ((r: UsageRun) => void)[] = []
  let starts = 0
  const meter = new SpendMeter({
    run: () => {
      starts++
      return new Promise<UsageRun>((res) => queue.push(res))
    },
    now: () => clock.t,
    random: () => random,
    startedAt: T0,
    connected: () => link.up,
    log: {
      info: (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, ...(fields ? { fields } : {}) }),
      debug: () => {},
      warn: (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, ...(fields ? { fields } : {}) }),
      error: (msg: string, fields?: Record<string, unknown>) => logs.push({ msg, ...(fields ? { fields } : {}) }),
      security: () => {},
    } as never,
  })
  const advance = (ms: number) => {
    clock.t += ms
    return clock.t
  }
  const finish = async (r: UsageRun) => {
    const res = queue.shift()
    if (!res) throw new Error('no run in flight')
    res(r)
    await meter.settled()
  }
  return { meter, clock, link, logs, advance, finish, starts: () => starts, inflight: () => queue.length }
}

describe('when it runs', () => {
  test('not at once: the first run is after a jittered 30 to 90 seconds', () => {
    expect([SPEND_START_MIN_MS, SPEND_START_SPAN_MS]).toEqual([30_000, 60_000])
    const a = rig(0)
    a.meter.tick(T0 + 29_999)
    expect(a.starts()).toBe(0)
    a.meter.tick(T0 + 30_000)
    expect(a.starts()).toBe(1)
    const b = rig(0.999)
    b.meter.tick(T0 + 89_000)
    expect(b.starts()).toBe(0)
    b.meter.tick(T0 + 90_000)
    expect(b.starts()).toBe(1)
  })

  test('one run in flight at most, however often it is asked', async () => {
    const r = rig()
    r.meter.tick(T0 + 31_000)
    r.meter.tick(T0 + 32_000)
    r.meter.onOpen(T0 + 33_000)
    r.meter.tick(T0 + 40 * MIN)
    expect(r.starts()).toBe(1)
    await r.finish(good())
    expect(r.starts()).toBe(1)
  })

  test('then every 30 minutes after the last run finished', async () => {
    expect(SPEND_EVERY_MS).toBe(30 * MIN)
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish(good())
    r.meter.tick(r.advance(29 * MIN))
    expect(r.starts()).toBe(1)
    r.meter.tick(r.advance(MIN))
    expect(r.starts()).toBe(2)
  })

  test('a failure backs off to the next 30 minutes, and an open does not break the back-off', async () => {
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish({ ok: false, reason: 'timeout' })
    r.meter.onOpen(r.advance(6 * MIN))
    r.meter.tick(r.advance(10 * MIN))
    expect(r.starts()).toBe(1)
    r.meter.tick(r.advance(14 * MIN))
    expect(r.starts()).toBe(2)
  })

  test('an app open asks again when the reading is over 5 minutes old, not before', async () => {
    expect(SPEND_OPEN_STALE_MS).toBe(5 * MIN)
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish(good())
    r.meter.onOpen(r.advance(4 * MIN + 59_000))
    expect(r.starts()).toBe(1)
    r.meter.onOpen(r.advance(2_000))
    expect(r.starts()).toBe(2)
  })

  test('an open before the first run is due starts it (nothing was asked yet)', () => {
    const r = rig()
    r.meter.onOpen(T0 + 5_000)
    expect(r.starts()).toBe(1)
  })

  test('a run that throws is a failure like any other: nothing escapes', async () => {
    const meter = new SpendMeter({
      run: () => Promise.reject(new Error('/home/alex/secret path')),
      now: () => T0,
      random: () => 0,
      startedAt: T0,
    })
    meter.tick(T0 + 31_000)
    await meter.settled()
    expect(meter.reading()).toBeUndefined()
  })

  test('close() stops everything: no run after it', () => {
    const r = rig()
    r.meter.close()
    r.meter.tick(T0 + 10 * MIN)
    r.meter.onOpen(T0 + 10 * MIN)
    expect(r.starts()).toBe(0)
  })
})

describe('a seat with no company limit is left alone for hours', () => {
  const personal: UsageRun = { ok: true, answer: { subscription_type: 'pro', rate_limits: null } }
  const noLogin: UsageRun = { ok: true, answer: { subscription_type: null, rate_limits: null } }
  const noExtra: UsageRun = { ok: true, answer: { subscription_type: 'team', rate_limits: { five_hour: {} } } }

  test.each([
    ['a personal plan', personal],
    ['no login', noLogin],
    ['no extra usage block', noExtra],
  ])('%s: the next run is 6 hours later, and an app open before then starts nothing', async (_n, run) => {
    expect(SPEND_QUIET_MS).toBe(6 * 60 * MIN)
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish(run)
    r.meter.onOpen(r.advance(7 * MIN))
    r.meter.tick(r.advance(40 * MIN))
    r.meter.tick(r.advance(5 * 60 * MIN + 12 * MIN)) // 5 h 59 min after the run
    r.meter.onOpen(r.clock.t)
    expect(r.starts()).toBe(1)
    r.meter.tick(r.advance(2 * MIN))
    expect(r.starts()).toBe(2)
  })

  test('a changed plan is noticed at the next run', async () => {
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish(personal)
    r.meter.tick(r.advance(SPEND_QUIET_MS))
    await r.finish(good())
    expect(r.meter.reading()?.kind).toBe('spend_limit')
  })

  test('the other reasons (another currency, extra usage off) keep the usual 30 minutes', async () => {
    for (const run of [good({ currency: 'EUR' }), good({ is_enabled: false })]) {
      const r = rig()
      r.meter.tick(r.advance(31_000))
      await r.finish(run)
      r.meter.tick(r.advance(31 * MIN))
      expect(r.starts()).toBe(2)
    }
  })
})

describe('only while the relay is connected', () => {
  test('nothing runs while it is down, however overdue; the first tick after it is back runs the overdue one', async () => {
    const r = rig()
    r.link.up = false
    r.meter.tick(r.advance(40_000))
    r.meter.onOpen(r.advance(1_000))
    r.meter.tick(r.advance(2 * 60 * MIN))
    expect(r.starts()).toBe(0)
    r.link.up = true
    r.meter.tick(r.advance(10_000))
    expect(r.starts()).toBe(1)
  })

  test('after a reconnect the 5-minute floor applies: a fresh reading is not asked again, a stale one is', async () => {
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish(good())
    r.link.up = false
    r.meter.tick(r.advance(MIN))
    r.link.up = true
    r.meter.tick(r.advance(MIN)) // the reading is 2 minutes old
    expect(r.starts()).toBe(1)
    r.link.up = false
    r.meter.tick(r.advance(10 * MIN))
    r.link.up = true
    r.meter.tick(r.advance(MIN)) // 13 minutes old, but not yet due (30)
    expect(r.starts()).toBe(2)
  })

  test('a failure back-off still holds across a reconnect', async () => {
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish({ ok: false, reason: 'timeout' })
    r.link.up = false
    r.meter.tick(r.advance(MIN))
    r.link.up = true
    r.meter.tick(r.advance(MIN))
    expect(r.starts()).toBe(1)
  })
})

describe('a reading belongs to its month', () => {
  test('at the first moment of a new calendar month (the Mac’s zone) last month’s dollars are dropped', async () => {
    const clock = { t: new Date(2026, 11, 31, 23, 0, 0).getTime() }
    const meter = new SpendMeter({
      run: () => Promise.resolve(good()),
      now: () => clock.t,
      random: () => 0,
      startedAt: clock.t - 31_000,
    })
    meter.tick(clock.t)
    await meter.settled()
    expect(meter.reading()?.used_usd).toBe(412.5)
    clock.t = new Date(2026, 11, 31, 23, 59, 59).getTime()
    expect(meter.reading()).toBeDefined()
    clock.t = new Date(2027, 0, 1, 0, 0, 1).getTime()
    expect(meter.reading()).toBeUndefined()
  })
})

describe('what it keeps', () => {
  test('a good answer becomes the spend_limit row, timed at the moment it finished', async () => {
    const r = rig()
    r.meter.tick(r.advance(31_000))
    expect(r.meter.reading()).toBeUndefined()
    r.advance(1_500)
    await r.finish(good())
    expect(r.meter.reading()).toEqual({
      kind: 'spend_limit',
      percent: 82.5,
      used_usd: 412.5,
      limit_usd: 500,
      period: 'monthly',
      as_of: new Date(r.clock.t).toISOString(),
    })
  })

  test('a failed run keeps the last good reading, with its true time; a changed plan or extra usage turned off clears it', async () => {
    const r = rig()
    r.meter.tick(r.advance(31_000))
    await r.finish(good())
    const first = r.meter.reading()
    r.meter.tick(r.advance(31 * MIN))
    await r.finish({ ok: false, reason: 'exit 1' })
    expect(r.meter.reading()).toEqual(first)
    r.meter.tick(r.advance(31 * MIN))
    await r.finish({ ok: true, answer: { subscription_type: 'pro', rate_limits: null } })
    expect(r.meter.reading()).toBeUndefined()
  })

  test('a personal plan, an off switch, another currency and a missing limit each give no reading', async () => {
    for (const run of [
      {
        ok: true,
        answer: {
          subscription_type: 'max',
          rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1 } },
        },
      },
      good({ is_enabled: false }),
      good({ currency: 'EUR' }),
      good({ monthly_limit: null }),
    ] as UsageRun[]) {
      const r = rig()
      r.meter.tick(r.advance(31_000))
      await r.finish(run)
      expect(r.meter.reading()).toBeUndefined()
    }
  })
})

describe('what is logged', () => {
  test('one info line per distinct reason, a reason code only, and nothing of the account', async () => {
    const r = rig()
    const account = {
      session: 'alex@example.com',
      organization: 'Acme Corp',
      organization_id: 'org_123',
      subscription_type: 'pro',
      rate_limits: { extra_usage: { monthly_limit: 987_654, used_credits: 12_345, currency: 'EUR' } },
    }
    for (const run of [
      { ok: false, reason: 'timeout' },
      { ok: false, reason: 'timeout' },
      { ok: true, answer: account },
      { ok: true, answer: account },
      { ok: false, reason: 'exit 1' },
    ] as UsageRun[]) {
      r.meter.tick(r.advance(SPEND_QUIET_MS + MIN))
      await r.finish(run)
    }
    expect(r.logs.map((l) => l.fields?.reason)).toEqual(['timeout', 'plan', 'exit 1'])
    const text = JSON.stringify(r.logs)
    for (const secret of ['alex@example.com', 'Acme', 'org_123', '987', '12345', 'EUR'])
      expect(text).not.toContain(secret)
    for (const l of r.logs) expect(Object.keys(l.fields ?? {})).toEqual(['reason'])
  })

  test('a success clears the memory, so the same reason logs again after it', async () => {
    const r = rig()
    for (const run of [{ ok: false, reason: 'timeout' }, good(), { ok: false, reason: 'timeout' }] as UsageRun[]) {
      r.meter.tick(r.advance(31 * MIN))
      await r.finish(run)
    }
    expect(r.logs.map((l) => l.fields?.reason)).toEqual(['timeout', 'timeout'])
  })
})

// ---- the pool -------------------------------------------------------------------------------------------------------

const workers: WorkersFileT = {
  v: 1,
  supervisor: { pid: 1, heartbeat_at: new Date(T0).toISOString(), workers_supported: true },
  unavailable: [],
  threads: {},
} as unknown as WorkersFileT
// a busy state is evidence its figures are fresh, so the pool times them at the state's own `at` (usage-pool.ts); an idle one is untimed
const mainState = (rate_limits: RateLimitT[] = [], at = T0, busy = false): SessionStateT => ({
  session_id: 'main-1',
  source: 'mod',
  capabilities: [],
  rate_limits,
  surfaces: [],
  busy,
  at: new Date(at).toISOString(),
})

describe('in the usage pool', () => {
  test('the poll drives the schedule, and an app open does too', async () => {
    const r = rig()
    const pool = new UsagePool(undefined, r.meter)
    pool.readThreads('/home/alex/.talos', workers, T0 + 10_000)
    expect(r.starts()).toBe(0)
    pool.readThreads('/home/alex/.talos', workers, T0 + 31_000)
    expect(r.starts()).toBe(1)
    r.advance(31_000)
    await r.finish(good())
    pool.onAppOpen(T0 + 31_000 + 6 * MIN)
    expect(r.starts()).toBe(2)
  })

  test('the reading rides main’s state with the dollars only when the relay lists usage-spend/1', async () => {
    const r = rig()
    const pool = new UsagePool(undefined, r.meter)
    r.meter.tick(r.advance(31_000))
    await r.finish(good())
    pool.setRelayFeatures([USAGE_AS_OF_FEATURE, USAGE_SPEND_FEATURE])
    const now = r.clock.t
    const out = pool.forApp(mainState(), now).rate_limits
    expect(out).toEqual([
      {
        kind: 'spend_limit',
        percent: 82.5,
        used_usd: 412.5,
        limit_usd: 500,
        period: 'monthly',
        as_of: new Date(now).toISOString(),
      },
    ])
    pool.setRelayFeatures([USAGE_AS_OF_FEATURE])
    expect(pool.forApp(mainState(), now).rate_limits).toEqual([
      { kind: 'spend_limit', percent: 82.5, as_of: new Date(now).toISOString() },
    ])
    pool.setRelayFeatures([])
    expect(pool.forApp(mainState(), now).rate_limits).toEqual([{ kind: 'spend_limit', percent: 82.5 }])
  })

  test('without a meter the state is exactly what it was (no spend reading appears)', () => {
    const pool = new UsagePool()
    const rl: RateLimitT[] = [{ kind: 'seven_day', percent: 35, resets_at: '2099-01-01T00:00:00.000Z' }]
    pool.setRelayFeatures([USAGE_AS_OF_FEATURE, USAGE_SPEND_FEATURE])
    expect(pool.forApp(mainState(rl), T0).rate_limits).toEqual(rl)
  })

  test('the newest of the two sources wins: the gateway’s newer reading beats the get_usage one, and the older does not', async () => {
    const r = rig()
    const pool = new UsagePool(undefined, r.meter)
    pool.setRelayFeatures([USAGE_AS_OF_FEATURE, USAGE_SPEND_FEATURE])
    r.meter.tick(r.advance(31_000))
    await r.finish(good())
    const reset = '2099-12-31T00:00:00.000Z'
    const row: RateLimitT = { kind: 'spend_limit', percent: 61, resets_at: reset }
    const via = (at: number) =>
      pool.forApp(mainState([row], at, true), Math.max(at, r.clock.t)).rate_limits.find((x) => x.kind === 'spend_limit')
    expect(via(r.clock.t + 60_000)).toMatchObject({ percent: 61 }) // the gateway's reading (through main) is newer
    const p2 = new UsagePool(undefined, r.meter)
    p2.setRelayFeatures([USAGE_AS_OF_FEATURE, USAGE_SPEND_FEATURE])
    const older = p2
      .forApp(mainState([row], r.clock.t - 60_000, true), r.clock.t)
      .rate_limits.find((x) => x.kind === 'spend_limit')
    expect(older).toMatchObject({ percent: 82.5, used_usd: 412.5 })
  })

  test('only one spend_limit row ever leaves, and the other kinds are untouched', async () => {
    const r = rig()
    const pool = new UsagePool(undefined, r.meter)
    r.meter.tick(r.advance(31_000))
    await r.finish(good())
    const week: RateLimitT = { kind: 'seven_day', percent: 35, resets_at: '2099-01-01T00:00:00.000Z' }
    const out = pool.forApp(mainState([week]), r.clock.t).rate_limits
    expect(out.map((x) => x.kind).sort()).toEqual(['seven_day', 'spend_limit'])
    expect(out.find((x) => x.kind === 'seven_day')).toEqual(week)
  })
})

describe('the usage governor', () => {
  const settings = DedicatedConfig.parse({ enabled: true })
  const spend = (percent: number): RateLimitT => ({
    kind: 'spend_limit',
    percent,
    used_usd: 500,
    limit_usd: 500,
    period: 'monthly',
    as_of: new Date(T0).toISOString(),
  })

  test('never blocks on spend_limit: at 100 percent alone it reads unknown, beside a calm plan it reads ok', () => {
    expect(governor(settings, { rate_limits: [spend(100)] }, T0)).toEqual({ state: 'unknown' })
    expect(
      governor(
        settings,
        { rate_limits: [spend(100), { kind: 'seven_day', percent: 10, as_of: new Date(T0).toISOString() }] },
        T0,
      ),
    ).toEqual({ state: 'ok' })
    expect(
      governor(
        settings,
        { rate_limits: [spend(100), { kind: 'five_hour', percent: 96, as_of: new Date(T0).toISOString() }] },
        T0,
      ).state,
    ).toBe('park_all')
  })
})
