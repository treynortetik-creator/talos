// What an SDK thread's usage messages become: the SDK's `rate_limit_event` and its `get_usage` probe turn into a W0 SdkUsageEvent
// (packages/protocol/src/sdk-host.ts) whose `limits` are the plan windows. T3's own logic is in claude-usage-limits.ts; this file only
// maps its windows onto W0's ids with W0's mapping (limitIdOfKind, packages/protocol/src/usage-readings.ts) and checks the result.
import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk'
import {
  limitIdOfKind,
  SdkLimitWindow,
  type SdkLimitWindowT,
  SdkUsageEvent,
  type SdkUsageEventT,
} from '@talos-app/protocol'
import {
  type ClaudeScopedLimitNames,
  claudeRateLimitEventToUpdate,
  claudeUsageResponseToLimits,
  usableSpendBudget,
} from './claude-usage-limits.ts'
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from './t3-usage-types.ts'

/** T3's company spend row; W0 calls it `spend_limit` (the reading kind the spend meter already uses). */
const T3_SPEND_ID = 'monthly_spend'
export const SPEND_WINDOW_ID = 'spend_limit'

/** One T3 window as a W0 window; undefined when its id does not fit W0's (a long model name). */
export function sdkWindow(w: ServerProviderUsageWindow, asOf: string): SdkLimitWindowT | undefined {
  const r = SdkLimitWindow.safeParse({
    id: w.id === T3_SPEND_ID ? SPEND_WINDOW_ID : limitIdOfKind(w.id),
    label: w.label,
    usedPct: w.usedPercent,
    ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
    asOf,
  })
  return r.success ? r.data : undefined
}

function eventOf(
  thread: string,
  windows: readonly ServerProviderUsageWindow[],
  asOf: string,
  rest: Partial<SdkUsageEventT> = {},
) {
  const limits = windows.flatMap((w) => sdkWindow(w, asOf) ?? [])
  const r = SdkUsageEvent.safeParse({ thread, ...(limits.length ? { limits } : {}), ...rest })
  return r.success ? r.data : undefined
}

/** A `rate_limit_event` message: one window, or nothing (an unnamed overage bucket, a message without a figure). */
export function usageEventFromRateLimit(
  thread: string,
  info: SDKRateLimitInfo,
  names: ClaudeScopedLimitNames,
  asOf: string,
): { event: SdkUsageEventT; windows: ServerProviderUsageWindow[] } | undefined {
  const update = claudeRateLimitEventToUpdate(info, names)
  const event = update && eventOf(thread, update.windows, asOf)
  return update && event?.limits ? { event, windows: [...update.windows] } : undefined
}

/** The company spend in dollars, only when the budget is in US dollars with a limit (W0's `spend` has no currency). */
function spendOf(rateLimits: object | null | undefined): SdkUsageEventT['spend'] {
  const b = rateLimits ? usableSpendBudget(rateLimits) : undefined
  if (b?.used.currency.trim() !== 'USD' || b.limit.amount_minor <= 0) return undefined
  const unit = 10 ** b.used.exponent
  return { usedUsd: b.used.amount_minor / unit, limitUsd: b.limit.amount_minor / unit, period: 'monthly' }
}

export type ProbeUsage = {
  limits: ServerProviderUsageLimits
  names: ClaudeScopedLimitNames
  /** The event the probe stands for; undefined when it holds no window (unsupported account, nothing yet). */
  event: SdkUsageEventT | undefined
}

/** The `get_usage` probe's answer. */
export function usageFromProbe(
  thread: string,
  response: Pick<SDKControlGetUsageResponse, 'rate_limits_available' | 'rate_limits'>,
  checkedAt: string,
): ProbeUsage {
  const { limits, names } = claudeUsageResponseToLimits({ response, checkedAt })
  const spend = spendOf(response.rate_limits)
  const event = eventOf(thread, limits.windows, checkedAt, spend ? { spend } : {})
  return { limits, names, event }
}
