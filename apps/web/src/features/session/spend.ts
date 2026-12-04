// The company spend meter (a `spend_limit` reading in `rate_limits`, protocol usage-spend.ts): what the header chip, the Session
// panel and the spoken label say. It replaces the weekly figure while there is a reading. Whole dollars only; a dollar figure is
// shown only when both the amount used and the limit are known, otherwise just the percent; nothing is ever made up.
import type { SessionStateT } from '@talos-app/protocol'
import { usageAge } from './usageAge.ts'

export type Spend = {
  /** 0-100: used over limit when both dollar figures are known, else the percent the gateway gave. */
  pct: number
  /** At or past the limit (the ring is full and warned). */
  over: boolean
  /** Whole dollars past the limit, only when that is at least one. */
  overBy?: number
  used?: number
  limit?: number
  period?: 'daily' | 'weekly' | 'monthly'
  resetsAt?: string
}

const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`
const PERIOD_WORDS = { monthly: ' this month', weekly: ' this week', daily: ' today' } as const
const periodWords = (s: Spend) => (s.period ? PERIOD_WORDS[s.period] : '')

/** The spend reading in a state, or undefined when there is none (the chip and panel then look exactly as they always did). */
export function spendOf(state: SessionStateT | undefined): Spend | undefined {
  const r = state?.rate_limits.find((x) => x.kind === 'spend_limit')
  if (!r) return undefined
  const dollars = r.used_usd !== undefined && r.limit_usd !== undefined && r.limit_usd > 0
  const raw = dollars ? ((r.used_usd as number) / (r.limit_usd as number)) * 100 : r.percent
  if (raw === undefined) return undefined
  const pct = Math.round(Math.min(100, Math.max(0, raw)))
  const over = dollars ? (r.used_usd as number) > (r.limit_usd as number) : pct >= 100
  const overBy = dollars && over ? Math.round((r.used_usd as number) - (r.limit_usd as number)) : 0
  return {
    pct,
    over,
    ...(overBy >= 1 ? { overBy } : {}),
    ...(dollars ? { used: r.used_usd as number, limit: r.limit_usd as number } : {}),
    ...(r.period ? { period: r.period } : {}),
    ...(r.resets_at ? { resetsAt: r.resets_at } : {}),
  }
}

/** "$412 of $1,000 this month" (and ", over by $12" past the limit), or "Company limit: 41% used" with only a percent. */
export function spendWords(s: Spend): string {
  if (s.used === undefined || s.limit === undefined) return `Company limit: ${s.pct}% used`
  return `${money(s.used)} of ${money(s.limit)}${periodWords(s)}${s.overBy ? `, over by ${money(s.overBy)}` : ''}`
}

/** The chip's row: `text` always, `more` only from the small breakpoint up (phones are narrow). */
export function spendChip(s: Spend): { text: string; more: string } {
  if (s.used === undefined || s.limit === undefined) return { text: `limit ${s.pct}%`, more: ' used' }
  if (s.overBy) return { text: `over by ${money(s.overBy)}`, more: '' }
  return { text: `${money(s.used)} of ${money(s.limit)}`, more: periodWords(s) }
}

/** What a screen reader hears for the usage part of the header button. */
export const spendSpoken = (s: Spend): string =>
  s.used === undefined || s.limit === undefined ? `company limit ${s.pct}% used` : `company limit ${spendWords(s)}`

/** "as of 3 min ago": always said for this meter ("just now" under two minutes); nothing when the Mac sent no time. */
export function spendAsOf(state: SessionStateT | undefined, nowMs: number): string | undefined {
  const age = usageAge(state, 'spend_limit', nowMs)
  if (age.words) return age.words
  const iso = state?.rate_limits.find((r) => r.kind === 'spend_limit')?.as_of
  return iso !== undefined && Number.isFinite(Date.parse(iso)) ? 'as of just now' : undefined
}
