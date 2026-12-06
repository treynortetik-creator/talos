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
  /** When present, this limit applies only to these provider model IDs. */
  readonly modelIds?: ReadonlyArray<string>
  readonly providerIds?: ReadonlyArray<string>
  /** 0 to 100. */
  readonly usedPercent: number
  /** ISO date-time. */
  readonly resetsAt?: string
  readonly windowDurationMins?: number
}

/** One kind of banked reset, such as Claude's weekly reset or its Fable-only reset. */
interface ServerProviderResetCreditOption {
  readonly creditId: string
  readonly label: string
  readonly description: string
  readonly availableCount: number
  readonly expiresAt?: string
}

interface ServerProviderResetCredits {
  readonly availableCount: number
  readonly nextExpiresAt?: string
  /** Pins hub redemption to the displayed credit, including retries from another client. */
  readonly nextCreditId?: string
  /** Present when resets differ in what they refill; redeem one by its `creditId`. */
  readonly options?: ReadonlyArray<ServerProviderResetCreditOption>
}

/** Clear bars for unavailable accounts; retain last good bars after a failed probe. */
export interface ServerProviderUsageLimits {
  readonly checkedAt: string
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>
  /** A $0 monthly spend cap has no percentage, so it cannot be a window. */
  readonly zeroSpendCap?: boolean
  readonly credentialFingerprint?: string
  readonly resetCredits?: ServerProviderResetCredits
  readonly externalUsage?: { readonly label: string; readonly url: string }
  readonly unavailable?: {
    readonly reason: 'unsupported' | 'probeFailed'
    readonly message?: string
  }
}

/** Partial updates merge windows by id; omitted windows remain unchanged. */
export interface ProviderUsageLimitsUpdate {
  readonly windows: ReadonlyArray<ServerProviderUsageWindow>
}
