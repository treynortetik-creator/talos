// Ported from t3code apps/server/src/provider/claudeUsageLimits.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); on bun:test.
import { describe, expect, it } from 'bun:test'
import { claudeRateLimitEventToUpdate, claudeUsageResponseToLimits } from '../../src/usage/claude-usage-limits.ts'

const checkedAt = '2026-07-18T10:00:00.000Z'
const noNames = { overageIncluded: undefined } as const

describe('claudeUsageResponseToLimits', () => {
  const enterpriseResponse = {
    rate_limits_available: true,
    rate_limits: {
      five_hour: null,
      seven_day: null,
      spend: {
        enabled: true,
        used: { amount_minor: 4_631, currency: 'USD', exponent: 2 },
        limit: { amount_minor: 50_000, currency: 'USD', exponent: 2 },
        percent: 9,
      },
      extra_usage: {
        is_enabled: true,
        used_credits: 4_631,
        monthly_limit: 50_000,
        utilization: 9.261999999999999,
        currency: 'USD',
        decimal_places: 2,
      },
    },
  }
  const monthlyWindow = {
    id: 'monthly_spend',
    kind: 'monthly' as const,
    label: 'Monthly spend',
    usedPercent: expect.closeTo(9.262, 10),
  }

  it('maps the captured Enterprise budget precisely, preferring spend beside rolling windows', () => {
    expect(claudeUsageResponseToLimits({ checkedAt, response: enterpriseResponse }).limits).toEqual({
      checkedAt,
      windows: [monthlyWindow],
    })
    const response = {
      ...enterpriseResponse,
      rate_limits: {
        ...enterpriseResponse.rate_limits,
        five_hour: { utilization: 12, resets_at: null },
        extra_usage: {
          ...enterpriseResponse.rate_limits.extra_usage,
          used_credits: 30_000,
          utilization: 60,
        },
      },
    }
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toEqual([
      {
        id: 'five_hour',
        kind: 'session',
        label: 'Session',
        usedPercent: 12,
        windowDurationMins: 300,
      },
      monthlyWindow,
    ])
  })
})

describe('claudeRateLimitEventToUpdate', () => {
  it("scales the 0–1 utilization and epoch-second reset onto the probe's window id", () => {
    expect(
      claudeRateLimitEventToUpdate(
        {
          status: 'allowed_warning',
          rateLimitType: 'seven_day',
          utilization: 0.85,
          resetsAt: 1_784_000_000,
        },
        noNames,
      ),
    ).toEqual({
      windows: [
        {
          id: 'seven_day',
          kind: 'weekly',
          label: 'Weekly',
          usedPercent: 85,
          windowDurationMins: 10080,
          resetsAt: '2026-07-14T03:33:20.000Z',
        },
      ],
    })
  })
})
