// The company spend meter's reading from Claude Code's own `get_usage` control answer (docs/CLAUDE-CODE.md; the answer is marked
// experimental there, so everything outside the figures is read leniently and the figures strictly). The bridge asks for it with a
// headless Claude Code run (router-free: apps/bridge/src/usage/), and this turns the answer into the `spend_limit` row of
// `rate_limits`, or says why there is none. The reason is a fixed code: it can reach a log line, an amount or a name never can.
import { type RateLimitT, SPEND_LIMIT_KIND } from './session.ts'

/** Plans whose members have a company spend limit: the meter is shown only for these (a personal plan with extra usage on keeps the weekly ring). */
export const SPEND_PLANS: readonly string[] = ['team', 'enterprise']

export type SpendParse = { ok: true; reading: RateLimitT } | { ok: false; reason: string }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const MAX_USD = 1e9

/**
 * The `spend_limit` reading in a get_usage answer (the `response` object of its control_response), taken at `asOf`.
 * Needs a team or enterprise plan, `rate_limits.extra_usage` an object with `is_enabled` true, `monthly_limit` above 0 and
 * `used_credits` at or above 0, both finite numbers (a string is no number), in USD (a missing or null currency is USD). The
 * amounts are minor units, so cents become dollars; the percent comes from the two amounts, held to 100, never from
 * `utilization`. The answer has no reset date, so none is made up.
 */
export function spendReadingFromUsage(raw: unknown, asOf: string): SpendParse {
  if (!isObj(raw)) return { ok: false, reason: 'shape' }
  const plan = typeof raw.subscription_type === 'string' ? raw.subscription_type.toLowerCase() : ''
  if (!SPEND_PLANS.includes(plan)) return { ok: false, reason: 'plan' }
  const extra = isObj(raw.rate_limits) ? raw.rate_limits.extra_usage : undefined
  if (!isObj(extra)) return { ok: false, reason: 'no extra usage' }
  if (extra.is_enabled !== true) return { ok: false, reason: 'extra usage off' }
  const cur = extra.currency
  if (cur !== undefined && cur !== null && !(typeof cur === 'string' && cur.toUpperCase() === 'USD'))
    return { ok: false, reason: 'currency' }
  const limit = extra.monthly_limit
  const used = extra.used_credits
  if (!finite(limit) || !finite(used) || limit <= 0 || used < 0) return { ok: false, reason: 'figures' }
  const limit_usd = Math.round(limit) / 100
  const used_usd = Math.round(used) / 100
  if (limit_usd <= 0 || limit_usd > MAX_USD || used_usd > MAX_USD) return { ok: false, reason: 'figures' }
  const percent = Math.min(100, Math.round((used_usd / limit_usd) * 1000) / 10)
  return { ok: true, reading: { kind: SPEND_LIMIT_KIND, percent, used_usd, limit_usd, period: 'monthly', as_of: asOf } }
}
