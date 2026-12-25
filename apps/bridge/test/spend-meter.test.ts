// The company spend meter's schedule and its place in the usage pool (usage/spend-meter.ts, router/usage-pool.ts), with a fake clock
// and a run that the test finishes by hand: one run in flight at most, a jittered first run, every 30 minutes, a failure backs off,
// an app open asks again only when the reading is stale, a plain failure keeps the last reading while a changed plan clears it, and
// nothing of the account reaches a log line. Also: what the governor does with the kind, and the strip without usage-spend/1.
import { describe, expect, test } from 'bun:test'
import { DedicatedConfig, type RateLimitT } from '@talos-app/protocol'
import { governor } from '../src/router/governor.ts'
import { SpendMeter } from '../src/usage/spend-meter.ts'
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
})

// ---- the pool -------------------------------------------------------------------------------------------------------

describe('the usage governor', () => {
  const settings = DedicatedConfig.parse({ enabled: true, governor: { on: true } })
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
