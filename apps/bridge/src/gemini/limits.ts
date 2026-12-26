// Adapted from t3code apps/server/src/provider/acp/AntigravityTurnOutcome.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// Why a turn of Gemini's did not complete, from the program's own reason and error text. Kept from T3: a refusal is a used-up plan, and the
// time it goes on is a moment, a delay, or words in the message. The text itself is never shown.
import type { AgentStop } from '../sdk-thread/stop-reason.ts'

const USED_UP =
  /QUOTA_EXHAUSTED|\bquota\b.*\b(?:exhausted|exceeded|reached)|\b(?:exhausted|exceeded|reached)\b.*\bquota\b/i
const BUSY = /RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|\b(?:429|503|529)\b/
const AT = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/
const DELAY = /\b(?:quotaResetDelay"?\s*:\s*"?|retryDelay"?\s*:\s*"?|Resets in )((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/
const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }

/** In seconds since 1970; undefined: nobody can say. */
function resetsAt(text: string, nowMs: number): number | undefined {
  const at = Date.parse(AT.exec(text)?.[1] ?? '')
  if (at > nowMs) return Math.ceil(at / 1000)
  let delay = 0
  for (const [, n, unit = ''] of (DELAY.exec(text)?.[1] ?? '').matchAll(/([\d.]+)(ms|h|m|s)/g))
    delay += Number(n) * (UNIT_MS[unit] ?? 0)
  return delay > 0 ? Math.ceil((nowMs + delay) / 1000) : undefined
}

export function stopOf(why: { reason?: unknown; error?: string }, nowMs = Date.now()): AgentStop | undefined {
  const text = why.error ?? ''
  if (why.reason === 'refusal' || USED_UP.test(text)) return { why: 'limit', resets_at: resetsAt(text, nowMs) }
  if (why.reason === 'max_tokens') return { why: 'too_long' }
  return BUSY.test(text) ? { why: 'busy' } : undefined
}
