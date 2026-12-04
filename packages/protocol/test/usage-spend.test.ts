// The company spend meter's data (usage-readings.ts, usage-spend.ts): the get_usage answer of Claude Code read strictly on its figures,
// the gateway's spend_limit window from a status line, dollars that travel only to a relay that lists usage-spend/1, and dollars kept
// across a newer reading that has only a percent.
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  IsoTs,
  newestReadings,
  type RateLimitT,
  readingsFromUsageFile,
  SessionState,
  sessionStateFromEngine,
  spendReadingFromUsage,
  USAGE_SPEND_FEATURE,
  withoutAsOf,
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
  it('has no resets_at: no reset date is invented', () => {
    const r = spendReadingFromUsage(answer(), AT)
    expect(r.ok && 'resets_at' in r.reading).toBe(false)
  })
  it('over the limit reads as 100 percent, with the real dollars', () => {
    const r = spendReadingFromUsage(answer({}, { monthly_limit: 50_000, used_credits: 51_200 }), AT)
    expect(r.ok && r.reading).toMatchObject({ percent: 100, used_usd: 512, limit_usd: 500 })
  })
  it('team and enterprise show it; a personal plan, an unknown or missing plan, or a wrong type does not', () => {
    for (const t of ['team', 'enterprise', 'Enterprise'])
      expect(spendReadingFromUsage(answer({ subscription_type: t }), AT).ok).toBe(true)
    for (const t of ['pro', 'max', null, undefined, '', 5, ['team']])
      expect(spendReadingFromUsage(answer({ subscription_type: t }), AT)).toEqual({ ok: false, reason: 'plan' })
  })
  it('currency: absent or null is USD, any other is no reading', () => {
    expect(spendReadingFromUsage(answer({}, { currency: undefined }), AT).ok).toBe(true)
    expect(spendReadingFromUsage(answer({}, { currency: null }), AT).ok).toBe(true)
    expect(spendReadingFromUsage(answer({}, { currency: 'usd' }), AT).ok).toBe(true)
    for (const c of ['EUR', 'GBP', '', 5])
      expect(spendReadingFromUsage(answer({}, { currency: c }), AT)).toEqual({ ok: false, reason: 'currency' })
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
  it('NaN and Infinity (which a JSON parser can hand over as numbers) are no reading', () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(spendReadingFromUsage(answer({}, { monthly_limit: v }), AT).ok).toBe(false)
      expect(spendReadingFromUsage(answer({}, { used_credits: v }), AT).ok).toBe(false)
    }
  })
  it('the reason is a fixed code, never a figure or a name', () => {
    const r = spendReadingFromUsage(
      answer({ subscription_type: 'pro', session: 'alex@example.com', organization: 'Acme' }),
      AT,
    )
    expect(r).toEqual({ ok: false, reason: 'plan' })
  })
  it('the reading fits the state, with as_of and the new fields', () => {
    const r = spendReadingFromUsage(answer(), AT)
    expect(r.ok && SessionState.safeParse(state([r.reading])).success).toBe(true)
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
  it('a percent above 100 is kept as 100', () => {
    expect(spend(read({ used_percentage: 140.5 }))?.percent).toBe(100)
  })
  it('a negative percent, a string percent and NaN lose the percent only', () => {
    expect(spend(read({ used_percentage: -3, used_usd: 1 }))).toEqual({ kind: 'spend_limit', used_usd: 1, as_of: AT })
    expect(spend(read({ used_percentage: '41' }))?.percent).toBeUndefined()
  })
  it.each([
    ['a string', '412'],
    ['negative', -1],
    ['past 1e9', 2e9],
    ['a bool', true],
    ['null', null],
  ])('a dollar figure that is %s is dropped, that one only', (_n, v) => {
    const r = spend(read({ used_percentage: 41, used_usd: v, limit_usd: 1000 }))
    expect(r).toEqual({ kind: 'spend_limit', percent: 41, limit_usd: 1000, as_of: AT })
  })
  it('an unknown period is dropped; daily and weekly are kept', () => {
    expect(spend(read({ used_percentage: 1, period: 'yearly' }))?.period).toBeUndefined()
    expect(spend(read({ used_percentage: 1, period: 'weekly' }))?.period).toBe('weekly')
    expect(spend(read({ used_percentage: 1, period: 'daily' }))?.period).toBe('daily')
  })
  it('every other window keeps only its two names, and a percent above 100 there is still dropped', () => {
    const r = read(
      { used_percentage: 1 },
      {
        seven_day: { used_percentage: 120, used_usd: 5, limit_usd: 6, period: 'daily' },
        five_hour: { used_percentage: 3, used_usd: 5 },
      },
    )
    expect(r.ok && r.readings.filter((x) => x.kind !== 'spend_limit')).toEqual([
      { kind: 'seven_day', as_of: AT },
      { kind: 'five_hour', percent: 3, as_of: AT },
    ])
  })
  it('the mod’s spend_limit at 120 percent reads as 100, a mod weekly at 120 is still dropped', () => {
    const r = sessionStateFromEngine(
      {
        id: 'm',
        usage: {
          rateLimits: [
            { kind: 'spend_limit', percentUsed: 120 },
            { kind: 'seven_day', percentUsed: 120 },
          ],
        },
      },
      { source: 'mod', capabilities: [], at: AT },
    )
    expect(r.ok && r.state.rate_limits).toEqual([{ kind: 'spend_limit', percent: 100 }, { kind: 'seven_day' }])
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
  it('names the feature', () => {
    expect(USAGE_SPEND_FEATURE).toBe('usage-spend/1')
  })
  it('this build reads the fields; an older app refuses them, so they go only to a relay that lists usage-spend/1', () => {
    expect(SessionState.safeParse(state(rows)).success).toBe(true)
    expect(OldState.safeParse(state(rows)).success).toBe(false)
    expect(OldState.safeParse(state(withoutSpend(rows))).success).toBe(true)
  })
  it('withoutSpend takes the three fields off and nothing else, in the order given', () => {
    expect(withoutSpend(rows)).toEqual([
      { kind: 'spend_limit', percent: 41, as_of: ago(2) },
      { kind: 'seven_day', percent: 10, resets_at: LATER, as_of: ago(2) },
    ])
    expect(withoutSpend(withoutAsOf(rows))[0]).toEqual({ kind: 'spend_limit', percent: 41 })
  })
  it('the dollars are bounded 0..1e9 and finite, the period is one of three', () => {
    const bad = (r: Record<string, unknown>) =>
      SessionState.safeParse(state([{ kind: 'spend_limit', ...r }] as never)).success
    expect(bad({ used_usd: -1 })).toBe(false)
    expect(bad({ limit_usd: 1e9 + 1 })).toBe(false)
    expect(bad({ used_usd: Number.NaN })).toBe(false)
    expect(bad({ period: 'yearly' })).toBe(false)
    expect(bad({ used_usd: 0, limit_usd: 1e9, period: 'daily' })).toBe(true)
  })
})

describe('dollars known are kept across a newer reading with only a percent', () => {
  const full: RateLimitT = {
    kind: 'spend_limit',
    percent: 41,
    resets_at: LATER,
    used_usd: 412,
    limit_usd: 1000,
    period: 'monthly',
    as_of: ago(9),
  }
  const bare: RateLimitT = { kind: 'spend_limit', percent: 43, resets_at: LATER, as_of: ago(1) }
  it('the newer percent wins and the dollars of the same period ride along', () => {
    for (const src of [
      [[full], [bare]],
      [[bare], [full]],
    ] as RateLimitT[][][])
      expect(newestReadings(src, NOW)).toEqual([{ ...bare, used_usd: 412, limit_usd: 1000, period: 'monthly' }])
  })
  it('not across another period (another resets_at), and not when either has no resets_at', () => {
    const other = { ...bare, resets_at: '2027-01-31T00:00:00.000Z' }
    expect(newestReadings([[full], [other]], NOW)).toEqual([other])
    const noReset = { kind: 'spend_limit', percent: 43, as_of: ago(1) } satisfies RateLimitT
    expect(newestReadings([[full], [noReset]], NOW)).toEqual([noReset])
    expect(newestReadings([[{ ...full, resets_at: undefined }], [bare]], NOW)).toEqual([bare])
  })
  it('a newer reading that has dollars keeps its own, and no other kind borrows dollars', () => {
    const own = { ...bare, used_usd: 430, limit_usd: 1000 }
    expect(newestReadings([[full], [own]], NOW)).toEqual([own])
    const week: RateLimitT = { kind: 'seven_day', percent: 5, resets_at: LATER, as_of: ago(1) }
    expect(newestReadings([[full], [week]], NOW).find((r) => r.kind === 'seven_day')).toEqual(week)
  })
  it('a reading whose window has reset donates nothing', () => {
    const old = { ...full, resets_at: ago(5) }
    const nowBare = { ...bare, resets_at: ago(5) }
    expect(newestReadings([[old], [nowBare]], NOW)).toEqual([])
  })
})
