// How old a usage reading is, in words (split out of logic.ts so spend.ts and logic.ts do not import each other).
import type { SessionStateT } from '@talos-app/protocol'

/** A reading older than this says how old it is; one older than USAGE_DIM_AFTER_MS is dimmed too. */
export const USAGE_AGE_AFTER_MS = 2 * 60_000
export const USAGE_DIM_AFTER_MS = 15 * 60_000

/**
 * How old the weekly reading is (`as_of`, the Mac's time; `nowMs` should be the relay's clock, as for card expiry). `words` is
 * "as of 3 min ago" once older than two minutes, undefined before; `dim` past fifteen. No `as_of` (an older Mac): neither. A time
 * ahead of `nowMs` (clocks a little apart) is fresh.
 */
export function usageAge(
  state: SessionStateT | undefined,
  kind: 'seven_day' | 'spend_limit',
  nowMs: number,
): { words?: string; dim: boolean } {
  const iso = state?.rate_limits.find((r) => r.kind === kind)?.as_of
  const t = iso === undefined ? Number.NaN : Date.parse(iso)
  if (!Number.isFinite(t)) return { dim: false }
  const age = Math.max(0, nowMs - t)
  if (age <= USAGE_AGE_AFTER_MS) return { dim: false }
  const min = Math.floor(age / 60_000)
  const words =
    min < 60
      ? `as of ${min} min ago`
      : min < 48 * 60
        ? `as of ${Math.floor(min / 60)} h ago`
        : `as of ${Math.floor(min / 1440)} d ago`
  return { words, dim: age > USAGE_DIM_AFTER_MS }
}
