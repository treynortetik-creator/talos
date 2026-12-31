import { describe, expect, test } from 'bun:test'
import { DedicatedConfig, type RateLimitT } from '@talos-app/protocol'
import { governor } from '../src/router/governor.ts'
import { SpendMeter } from '../src/usage/spend-meter.ts'
import type { UsageRun } from '../src/usage/spend-runner.ts'
import { resolveSpendClaude } from '../src/usage/spend-wiring.ts'

test('flag:TALOS_APP_NO_SPEND_METER keeps the meter from using the executable on PATH', () => {
  const { PATH } = process.env
  expect(resolveSpendClaude({ PATH })).toBeDefined()
  expect(resolveSpendClaude({ PATH, TALOS_APP_NO_SPEND_METER: '1' })).toBeUndefined()
})

const T0 = Date.parse('2026-12-01T12:00:00.000Z')

const good = (): UsageRun => ({
  ok: true,
  answer: {
    subscription_type: 'enterprise',
    rate_limits: {
      extra_usage: { is_enabled: true, monthly_limit: 50_000, used_credits: 41_250, utilization: 1, currency: 'USD' },
    },
  },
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
