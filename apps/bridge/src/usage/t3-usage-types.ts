// Taken from t3code packages/contracts/src/{providerRuntime,providerUsageLimits}.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); plain types.

export type RuntimeTurnState = 'completed' | 'failed' | 'interrupted' | 'cancelled'

// Input includes cache reads/writes; output includes the optional reasoningTokens subset.
interface TurnTokenUsageCommonFields {
  readonly usageScope: 'main_agent'
  readonly cachedInputTokens?: number
  readonly cacheCreationTokens?: number
  readonly reasoningTokens?: number
  readonly hasSubagents: boolean
  // Native model ids the provider reported for the main agent's work. Absent means unknown.
  readonly models?: ReadonlyArray<string>
  // The provider ran a local command; its counters describe that result, not model work.
  readonly localCommand?: boolean
  // Provider-ledger counts beyond the main agent, such as native subagents and compaction.
  readonly otherUsage?: { readonly inputTokens: number; readonly outputTokens: number }
}

export type TurnTokenUsage =
  | (TurnTokenUsageCommonFields & {
      readonly usageStatus: 'complete'
      readonly inputTokens: number
      readonly outputTokens: number
    })
  | (TurnTokenUsageCommonFields & {
      readonly usageStatus: 'partial' | 'unavailable'
      readonly inputTokens?: number
      readonly outputTokens?: number
    })

/** Stable per-provider ids let sparse updates merge with full probes. */
export interface ServerProviderUsageWindow {
  readonly id: string
  readonly kind: 'session' | 'weekly' | 'monthly' | 'other'
  readonly label: string
  /** 0 to 100. */
  readonly usedPercent: number
  /** ISO date-time. */
  readonly resetsAt?: string
  readonly windowDurationMins?: number
}

/** Clear bars for unavailable accounts; retain last good bars after a failed probe. */
export interface ServerProviderUsageLimits {
  readonly checkedAt: string
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>
  readonly unavailable?: {
    readonly reason: 'unsupported' | 'probeFailed'
  }
}

/** Partial updates merge windows by id; omitted windows remain unchanged. */
export interface ProviderUsageLimitsUpdate {
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>
}
