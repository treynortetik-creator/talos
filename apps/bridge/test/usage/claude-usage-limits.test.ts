// Ported from t3code apps/server/src/provider/claudeUsageLimits.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); on bun:test.
import { describe, expect, it } from 'bun:test'
import { claudeRateLimitEventToUpdate, claudeUsageResponseToLimits } from '../../src/usage/claude-usage-limits.ts'

const checkedAt = '2026-07-18T10:00:00.000Z'
const noNames = { overageIncluded: undefined } as const

describe('claudeUsageResponseToLimits', () => {
  it('derives monthly spend from minor units even when utilization is rounded', () => {
    const spend = {
      enabled: true,
      used: { amount_minor: 4631, currency: 'USD', exponent: 2 },
      limit: { amount_minor: 50000, currency: 'USD', exponent: 2 },
      percent: 9,
    }
    const response = {
      rate_limits_available: true,
      rate_limits: { spend, five_hour: { utilization: 12, resets_at: null } },
    }
    expect(claudeUsageResponseToLimits({ checkedAt, response }).limits.windows).toContainEqual(
      expect.objectContaining({ id: 'monthly_spend', usedPercent: expect.closeTo(9.262, 10) }),
    )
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
    ).toMatchObject({
      windows: [
        {
          id: 'seven_day',
          usedPercent: 85,
          resetsAt: '2026-07-14T03:33:20.000Z',
        },
      ],
    })
  })
})
