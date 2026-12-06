// Ported from t3code apps/server/src/provider/claudeUsageLimits.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); Effect Schema, Option and Ref replaced by plain TypeScript, the date helpers use Date.
import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk'
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from './t3-usage-types.ts'
import { clampPercent, makeUnavailableUsageLimits, makeUsageLimits } from './usage-limits.ts'

const SESSION_MINS = 5 * 60
const WEEK_MINS = 7 * 24 * 60

const WINDOWS: Readonly<Record<string, Pick<ServerProviderUsageWindow, 'kind' | 'label' | 'windowDurationMins'>>> = {
  five_hour: { kind: 'session', label: 'Session', windowDurationMins: SESSION_MINS },
  seven_day: { kind: 'weekly', label: 'Weekly', windowDurationMins: WEEK_MINS },
}

/** Reuse probed display names for streamed bucket types so mid-turn updates target the same row. */
const OVERAGE_INCLUDED_EVENT_TYPE = 'seven_day_overage_included'

// The SDK does not yet type the spend budget returned by `get_usage`.
interface SpendMoney {
  readonly amount_minor: number
  readonly currency: string
  readonly exponent: number
}
export interface SpendBudget {
  readonly enabled: boolean
  readonly used: SpendMoney
  readonly limit: SpendMoney
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNatural = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
function readMoney(v: unknown): SpendMoney | undefined {
  if (!isRecord(v)) return undefined
  const { amount_minor, currency, exponent } = v
  if (!isNatural(amount_minor) || !isNatural(exponent) || typeof currency !== 'string' || currency.length === 0)
    return undefined
  return { amount_minor, currency, exponent }
}
/** The spend budget when it has the shape the CLI sends; undefined for anything else. */
function readSpendBudget(v: unknown): SpendBudget | undefined {
  if (!isRecord(v) || typeof v.enabled !== 'boolean') return undefined
  const used = readMoney(v.used)
  const limit = readMoney(v.limit)
  return used && limit ? { enabled: v.enabled, used, limit } : undefined
}

export interface ClaudeScopedLimitNames {
  readonly overageIncluded: string | undefined
}

const SCOPED_WINDOW_PREFIX = 'seven_day_'
const scopeToken = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_')

function scopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`
}

function scopedWindow(
  displayName: string,
  usedPercent: number,
  resetsAt: string | undefined,
): ServerProviderUsageWindow {
  return {
    id: scopedWindowId(displayName),
    kind: 'weekly',
    label: `Weekly · ${displayName}`,
    windowDurationMins: WEEK_MINS,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function percentFromAmounts(used: number | null | undefined, limit: number | null | undefined) {
  if (
    typeof used !== 'number' ||
    typeof limit !== 'number' ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined
  }
  const percent = (used / limit) * 100
  return Number.isFinite(percent) ? clampPercent(percent) : undefined
}

/** The spend budget that counts for a percent: enabled, one currency and scale on both sides. Undefined otherwise. */
export function usableSpendBudget(rateLimits: object): SpendBudget | undefined {
  const spend = readSpendBudget((rateLimits as { readonly spend?: unknown }).spend)
  return spend?.enabled &&
    spend.used.currency.trim().length > 0 &&
    spend.used.currency.trim() === spend.limit.currency.trim() &&
    spend.used.exponent === spend.limit.exponent
    ? spend
    : undefined
}

function readSpendPercent(rateLimits: NonNullable<SDKControlGetUsageResponse['rate_limits']>) {
  const spend = usableSpendBudget(rateLimits)
  // Minor-unit ratios require matching currency and scale; spend.percent is rounded.
  if (spend) {
    const percent = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor)
    if (percent !== undefined) return percent
  }

  const extra = rateLimits.extra_usage
  if (extra?.is_enabled !== true) return undefined
  const percent = percentFromAmounts(extra.used_credits, extra.monthly_limit) ?? extra.utilization
  return typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 ? clampPercent(percent) : undefined
}

/**
 * `model_scoped` shipped in the CLI after the SDK typings we pin, so it is
 * read structurally until the `.d.ts` catches up.
 */
interface ModelScopedWindow {
  readonly display_name: string
  readonly utilization: number | null
  readonly resets_at: string | null
}

function readModelScoped(rateLimits: object): ReadonlyArray<ModelScopedWindow> {
  const raw = (rateLimits as { readonly model_scoped?: unknown }).model_scoped
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (entry): entry is ModelScopedWindow =>
      typeof entry === 'object' && entry !== null && typeof (entry as ModelScopedWindow).display_name === 'string',
  )
}

function isoFromEpochSeconds(value: number | undefined): string | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  const dt = new Date(value * 1000)
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString()
}

function isoFromString(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  const dt = new Date(value)
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString()
}

function makeWindow(id: string, usedPercent: number, resetsAt: string | undefined): ServerProviderUsageWindow {
  const window = WINDOWS[id]
  if (!window) throw new Error(`no such plan window: ${id}`)
  return {
    id,
    ...window,
    usedPercent: clampPercent(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  }
}

/** Stream utilization is 0-1. Drop unnamed overage buckets until probed to avoid unreconcilable rows. */
export function claudeRateLimitEventToUpdate(
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
): ProviderUsageLimitsUpdate | undefined {
  const type: string | undefined = info.rateLimitType
  if (!type || typeof info.utilization !== 'number') {
    return undefined
  }
  const usedPercent = info.utilization * 100
  const resetsAt = isoFromEpochSeconds(info.resetsAt)
  if (type in WINDOWS) {
    return { windows: [makeWindow(type, usedPercent, resetsAt)] }
  }
  if (type === OVERAGE_INCLUDED_EVENT_TYPE && names.overageIncluded) {
    return { windows: [scopedWindow(names.overageIncluded, usedPercent, resetsAt)] }
  }
  return undefined
}

/** get_usage percentages are already 0-100. */
export function claudeUsageResponseToLimits(input: {
  readonly response: Pick<SDKControlGetUsageResponse, 'rate_limits_available' | 'rate_limits'>
  readonly checkedAt: string
}): { readonly limits: ServerProviderUsageLimits; readonly names: ClaudeScopedLimitNames } {
  const { response, checkedAt } = input
  if (!response.rate_limits_available || !response.rate_limits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: response.rate_limits_available ? 'probeFailed' : 'unsupported',
      }),
      names: { overageIncluded: undefined },
    }
  }
  const windows: ServerProviderUsageWindow[] = []
  for (const id of Object.keys(WINDOWS)) {
    const window = response.rate_limits[id as 'five_hour' | 'seven_day']
    if (!window || typeof window.utilization !== 'number') continue
    windows.push(makeWindow(id, window.utilization, isoFromString(window.resets_at)))
  }
  // The CLI's overage allowlist currently has one model; events refer to its first entry.
  let overageIncluded: string | undefined
  for (const entry of readModelScoped(response.rate_limits)) {
    if (typeof entry.utilization !== 'number') continue
    windows.push(scopedWindow(entry.display_name, entry.utilization, isoFromString(entry.resets_at)))
    overageIncluded ??= entry.display_name
  }
  const spendPercent = readSpendPercent(response.rate_limits)
  const extra = response.rate_limits.extra_usage
  if (spendPercent !== undefined) {
    windows.push({
      id: 'monthly_spend',
      kind: 'monthly',
      label: 'Monthly spend',
      usedPercent: spendPercent,
    })
  }
  return {
    limits: {
      ...makeUsageLimits({ checkedAt, windows }),
      ...(extra?.is_enabled && extra.monthly_limit === 0 ? { zeroSpendCap: true } : {}),
    },
    names: { overageIncluded },
  }
}
