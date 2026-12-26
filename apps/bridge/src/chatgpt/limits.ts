// Ported from t3code apps/server/src/provider/codexUsageLimits.ts, commit e783df70 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// When ChatGPT's plan is used up: the moment it goes on, from Codex's own `account/rateLimits/read`. Kept from T3: every window that is full
// must be over first, and one without a time means no time can be said. Left out: the numbers themselves, credits, limits of single models.
type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {})

/** In seconds since 1970; undefined: nobody can say. */
export function resetsAt(answer: unknown, nowMs: number): number | undefined {
  const all = obj(answer)
  const plan = obj(obj(all.rateLimitsByLimitId).codex ?? all.rateLimits)
  const own = obj(plan.individualLimit)
  const windows = [plan.primary, plan.secondary]
    .map(obj)
    .concat(
      typeof own.remainingPercent === 'number'
        ? { usedPercent: 100 - own.remainingPercent, resetsAt: own.resetsAt }
        : [],
    )
  let last: number | undefined
  for (const w of windows) {
    if (typeof w.usedPercent !== 'number' || w.usedPercent < 100) continue
    if (typeof w.resetsAt !== 'number' || !(w.resetsAt > 0)) return undefined
    if (w.resetsAt * 1000 > nowMs) last = Math.max(last ?? 0, w.resetsAt)
  }
  return last
}
