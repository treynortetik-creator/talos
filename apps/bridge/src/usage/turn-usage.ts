// The SDK runner's one usage hook: a turn's `result` becomes a W0 `SdkUsageEvent` ({thread, turn, tokens, costUsd}) and one live entry in
// the token ledger. The per-turn arithmetic is claude-turn-token-usage.ts; what counts once across the live path and the transcript is
// token-ledger.ts. A result that carries no usage, or whose usage is unavailable, emits nothing and is audited by a fixed code.
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { SdkUsageEvent, type SdkUsageEventT } from '@talos-app/protocol'
import type { SdkMessage } from '../sdk-thread/port.ts'
import { normalizeClaudeTurnTokenUsage } from './claude-turn-token-usage.ts'
import type { TokenLedger } from './token-ledger.ts'
import type { Channels } from './transcript-reader.ts'

export type TurnUsageDeps = {
  ledger: TokenLedger
  now: () => number
  emit?: (e: SdkUsageEventT) => void
  audit: (event: string, fields?: Record<string, string>) => void
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0)

/** The result's own channel counts, named as the ledger names them. */
export function resultChannels(usage: unknown): Channels {
  const u = (usage ?? {}) as Record<string, unknown>
  return {
    input: count(u.input_tokens),
    cacheNew: count(u.cache_creation_input_tokens),
    cacheRead: count(u.cache_read_input_tokens),
    output: count(u.output_tokens),
  }
}

/**
 * The hook the runner calls on a result: (thread, the result, when the turn started or null). It never throws into the runner or rejects,
 * and the runner does not wait: a result that comes while the ledger is still being opened is counted once it is.
 */
export function createTurnUsageHook(
  d: TurnUsageDeps,
): (thread: string, result: SdkMessage, startedAt: string | null | undefined) => Promise<void> {
  return async (thread, result, startedAt) => {
    try {
      const subtype = (result.subtype ?? 'success') as SDKResultMessage['subtype']
      const status = normalizeClaudeTurnTokenUsage({ subtype, usage: result.usage }, false, 'completed')
      if (status.usageStatus === 'unavailable') {
        d.audit('sdk_usage_unavailable', { thread, subtype: String(result.subtype ?? '') })
        return
      }
      const endMs = d.now()
      const started = startedAt == null ? Number.NaN : Date.parse(startedAt)
      const duration = count(result.duration_ms)
      const tokens = resultChannels(result.usage)
      const cost =
        typeof result.total_cost_usd === 'number' && result.total_cost_usd >= 0 ? result.total_cost_usd : undefined
      const turn = await d.ledger.recordLive({
        ...(typeof result.uuid === 'string' && result.uuid.length > 0 ? { key: result.uuid } : {}),
        thread,
        sessionId: result.session_id ?? '',
        startMs: Number.isNaN(started) ? endMs - duration : started,
        endMs,
        tokens,
        ...(cost !== undefined ? { costUsd: cost } : {}),
      })
      const event = SdkUsageEvent.safeParse({
        thread,
        turn,
        tokens: { input: tokens.input, output: tokens.output, cacheRead: tokens.cacheRead, cacheNew: tokens.cacheNew },
        ...(cost !== undefined ? { costUsd: cost } : {}),
      })
      if (!event.success) d.audit('sdk_usage_event_invalid', { thread })
      else d.emit?.(event.data)
    } catch (e) {
      d.audit('sdk_usage_hook_failed', { thread, error: (e as Error).message })
    }
  }
}
