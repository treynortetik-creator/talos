// Taken from t3code packages/provider-core/src/server/usageLimits.test.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); on bun:test.
import { describe, expect, it } from 'bun:test'
import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from '../../src/usage/usage-limits.ts'

const checkedAt = '2026-09-03T12:00:00.000Z'
const session = {
  id: 'five_hour',
  kind: 'session',
  label: 'Session',
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: '2026-09-03T14:00:00.000Z',
} as const
const weekly = {
  id: 'seven_day',
  kind: 'weekly',
  label: 'Weekly',
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const
const published = { checkedAt, windows: [session, weekly] }

describe('applyUsageLimitsUpdate', () => {
  it('upserts by id and keeps the reset a percent-only update omits', () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: '2026-09-03T12:00:05.000Z',
      update: {
        windows: [{ id: 'five_hour', kind: 'session', label: 'Session', usedPercent: 55 }],
      },
    })
    expect(next).not.toBe(published)
    expect(next).toEqual({
      checkedAt: '2026-09-03T12:00:05.000Z',
      windows: [{ ...session, usedPercent: 55 }, weekly],
    })
  })
})

describe('resolveUsageLimitsAfterProbe', () => {
  it('keeps the last good windows through a failed probe but not an unsupported one', () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: 'probeFailed' as const } }
    const unsupported = { checkedAt, windows: [], unavailable: { reason: 'unsupported' as const } }
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published)
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported)
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed)
  })
})
