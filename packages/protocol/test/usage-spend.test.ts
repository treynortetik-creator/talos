// The company spend meter's data (usage-readings.ts, usage-spend.ts): the get_usage answer of Claude Code read strictly on its figures,
// the gateway's spend_limit window from a status line, dollars that travel only to a relay that lists usage-spend/1, and dollars kept
// across a newer reading that has only a percent.
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  IsoTs,
  type RateLimitT,
  readingsFromUsageFile,
  SessionState,
  spendReadingFromUsage,
  withoutSpend,
} from '../src/index.ts'

const NOW = Date.parse('2026-12-01T12:00:00.000Z')
const AT = new Date(NOW).toISOString()
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()
const LATER = '2026-12-31T00:00:00.000Z'
const SID = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'

// the answer's shape from Claude Code's own schema (experimental); amounts are minor units of `currency`
const answer = (over: Record<string, unknown> = {}, extra: Record<string, unknown> | null = {}) => ({
  session: 'x',
  subscription_type: 'enterprise',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 3 },
    extra_usage:
      extra === null
        ? null
        : {
            is_enabled: true,
            monthly_limit: 50_000,
            used_credits: 41_250,
            utilization: 82.5,
            currency: 'USD',
            ...extra,
          },
  },
  ...over,
})

describe('the get_usage answer as a spend reading', () => {
  it('cents become dollars and the percent comes from the two amounts, not from utilization', () => {
    expect(spendReadingFromUsage(answer(), AT)).toEqual({
      ok: true,
      reading: { kind: 'spend_limit', percent: 82.5, used_usd: 412.5, limit_usd: 500, period: 'monthly', as_of: AT },
    })
    const r = spendReadingFromUsage(answer({}, { utilization: 1 }), AT)
    expect(r.ok && r.reading.percent).toBe(82.5)
    const small = spendReadingFromUsage(answer({}, { monthly_limit: 3, used_credits: 1 }), AT)
    expect(small.ok && small.reading).toMatchObject({ percent: 33.3, used_usd: 0.01, limit_usd: 0.03 })
  })
  it('team and enterprise show it; a personal plan, an unknown or missing plan, or a wrong type does not', () => {
    for (const t of ['team', 'enterprise', 'Enterprise'])
      expect(spendReadingFromUsage(answer({ subscription_type: t }), AT).ok).toBe(true)
    for (const t of ['pro', 'max', null, undefined, '', 5, ['team']])
      expect(spendReadingFromUsage(answer({ subscription_type: t }), AT)).toEqual({ ok: false, reason: 'plan' })
  })
  it.each([
    ['extra_usage null', answer({}, null)],
    ['extra_usage missing', { subscription_type: 'team', rate_limits: { five_hour: {} } }],
    ['rate_limits null', answer({ rate_limits: null })],
    ['rate_limits a list', answer({ rate_limits: [] })],
    ['extra_usage a string', answer({ rate_limits: { extra_usage: 'on' } })],
    ['is_enabled false', answer({}, { is_enabled: false })],
    ['is_enabled "true"', answer({}, { is_enabled: 'true' })],
    ['is_enabled missing', answer({}, { is_enabled: undefined })],
    ['monthly_limit null', answer({}, { monthly_limit: null })],
    ['monthly_limit 0', answer({}, { monthly_limit: 0 })],
    ['monthly_limit negative', answer({}, { monthly_limit: -5 })],
    ['monthly_limit a string', answer({}, { monthly_limit: '50000' })],
    ['monthly_limit a bool', answer({}, { monthly_limit: true })],
    ['used_credits null', answer({}, { used_credits: null })],
    ['used_credits negative', answer({}, { used_credits: -1 })],
    ['used_credits a string', answer({}, { used_credits: '1' })],
    ['used_credits missing', answer({}, { used_credits: undefined })],
    ['monthly_limit huge', answer({}, { monthly_limit: 1e12 })],
    ['used_credits huge', answer({}, { used_credits: 1e12 })],
    ['not an object', 'no'],
    ['null', null],
    ['a list', [answer()]],
  ])('%s: no reading', (_n, raw) => {
    expect(spendReadingFromUsage(raw, AT).ok).toBe(false)
  })
})

const state = (rows: RateLimitT[]) => ({
  session_id: 'main-1',
  source: 'mod',
  capabilities: ['stop'],
  rate_limits: rows,
  surfaces: [],
  at: AT,
})

describe('the gateway spend_limit window from a status line', () => {
  const read = (spend: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    readingsFromUsageFile(
      { v: 1, session_id: SID, at: NOW / 1000, rate_limits: { spend_limit: spend, ...extra } },
      { sessionId: SID, nowMs: NOW },
    )
  const spend = (r: ReturnType<typeof read>) => (r.ok ? r.readings.find((x) => x.kind === 'spend_limit') : undefined)

  it('keeps used_usd, limit_usd and period beside the percent and the reset', () => {
    const r = spend(
      read({
        used_percentage: 41,
        resets_at: Date.parse(LATER) / 1000,
        used_usd: 412.5,
        limit_usd: 1000,
        period: 'monthly',
      }),
    )
    expect(r).toEqual({
      kind: 'spend_limit',
      percent: 41,
      resets_at: LATER,
      used_usd: 412.5,
      limit_usd: 1000,
      period: 'monthly',
      as_of: AT,
    })
  })
})

describe('the new fields on the wire, old and new peers', () => {
  const OldRow = z.strictObject({
    kind: z.string().max(24),
    percent: z.number().min(0).max(100).optional(),
    resets_at: IsoTs.optional(),
    as_of: IsoTs.optional(),
  })
  const OldState = SessionState.extend({ rate_limits: z.array(OldRow).max(6).default([]) })
  const rows: RateLimitT[] = [
    { kind: 'spend_limit', percent: 41, used_usd: 412, limit_usd: 1000, period: 'monthly', as_of: ago(2) },
    { kind: 'seven_day', percent: 10, resets_at: LATER, as_of: ago(2) },
  ]
  it('this build reads the fields; an older app refuses them, so they go only to a relay that lists usage-spend/1', () => {
    expect(SessionState.safeParse(state(rows)).success).toBe(true)
    expect(OldState.safeParse(state(rows)).success).toBe(false)
    expect(OldState.safeParse(state(withoutSpend(rows))).success).toBe(true)
  })
})
