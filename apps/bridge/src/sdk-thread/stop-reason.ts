// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts (resultUserFacingError, terminalResultError, terminalStatusFromResult), commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// Why an SDK thread's turn ended, read from the turn's own `result` message (subtype, terminal_reason, errors, api_error_status) and
// from nothing else: never from the transcript file. The words follow the pane stop line's rules (router/stop-reason-words.ts): the
// thread's name first, FIXED phrases only, and nothing from a result's text or errors is ever put in a line. A stream that ends with
// no result (a crash) has no result to read: it is the runner's exit path (childEnded), not this file.
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { title } from '../router/session-error-words.ts'
import { isUsageLimit, type UsageLimitHit, usageLimitWords } from '../router/stop-reason-words.ts'
import type { SdkMessage } from './port.ts'

type Terminal = SDKResultMessage['terminal_reason']

/** Exclude CLI-internal "[ede_diagnostic] ..." telemetry from error banners. */
export function resultUserFacingError(result: SDKResultMessage): string | undefined {
  const errors = 'errors' in result && Array.isArray(result.errors) ? result.errors : []
  if (result.subtype === 'success' && !result.is_error) {
    return undefined
  }
  return errors.find((error): error is string => typeof error === 'string' && !error.startsWith('[ede_diagnostic]'))
}

const CONTEXT_WINDOW_FULL_ERROR =
  "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread."

export function terminalResultError(reason: Terminal, failureHint?: string): string | undefined {
  switch (reason) {
    case 'api_error':
      return failureHint ?? 'Claude gave up after repeated API errors.'
    case 'malformed_tool_use_exhausted':
      return 'Claude gave up after repeated malformed tool calls.'
    case 'budget_exhausted':
      return "Claude stopped: the turn's token budget was exhausted."
    case 'structured_output_retry_exhausted':
      return 'Claude could not produce the requested structured output.'
    case 'tool_deferred_unavailable':
      return 'Claude could not resume a deferred tool call: the tool is no longer available.'
    case 'turn_setup_failed':
      return 'Claude could not start the turn.'
    case 'blocking_limit':
      // blocking_limit also means context exhaustion; only rate-limit evidence sets the hint.
      return failureHint ?? CONTEXT_WINDOW_FULL_ERROR
    case 'rapid_refill_breaker':
      return 'Claude stopped: the context refilled too quickly after compaction.'
    case 'prompt_too_long':
      return CONTEXT_WINDOW_FULL_ERROR
    case 'image_error':
      return 'Claude stopped: an image in the conversation could not be processed.'
    case 'model_error':
      return 'Claude stopped: the model returned an error.'
    default:
      return undefined
  }
}

function isOverloadedResult(result: SDKResultMessage): boolean {
  return result.subtype === 'success' && result.api_error_status === 529
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'cancelled'

export function terminalStatusFromResult(message: SDKResultMessage, failureHint?: string): TurnStatus {
  // Explicit abort reasons override success envelopes with is_error=false.
  if (message.terminal_reason === 'aborted_tools' || message.terminal_reason === 'aborted_streaming') {
    return 'interrupted'
  }
  if (message.stop_reason === 'refusal') return 'failed'
  if (message.subtype === 'success') {
    // The SDK can report API failures as subtype "success" with is_error set.
    // Talos has no rate-limit evidence to pass as a hint, so an is_error success is a failure here (T3 needs the hint for that).
    return isOverloadedResult(message) ||
      message.api_error_status === 429 ||
      terminalResultError(message.terminal_reason, failureHint) !== undefined ||
      message.is_error
      ? 'failed'
      : 'completed'
  }
  const errorText = (Array.isArray(message.errors) ? message.errors : []).join('\n').toLowerCase()
  if (errorText.includes('interrupt')) {
    return 'interrupted'
  }
  if (errorText.includes('cancel')) {
    return 'cancelled'
  }
  return 'failed'
}

/** What the owner reads when a thread's turn failed, by what the result says. `agent` is the thread's name as the app shows it. */
export const SDK_STOP_LINE = {
  /** A terminal_reason with words of its own (terminalResultError's text, fixed). */
  reason: (agent: string, text: string) => `${agent} stopped early. ${text}`,
  overloaded: (agent: string) =>
    `${agent} stopped: Claude's servers are overloaded. That is usually temporary. Send a message to carry on.`,
  usage: (agent: string, hit: UsageLimitHit | undefined, nowMs: number, zone?: string) =>
    `${agent} stopped: ${usageLimitWords(hit, nowMs, zone)}`,
  rate: (agent: string) => `${agent} stopped: Claude wants a short pause. Send a message in a minute to try again.`,
  maxTurns: (agent: string) =>
    `${agent} stopped: it reached the limit of steps for one turn. Send "go on" to have it carry on.`,
  maxBudget: (agent: string) => `${agent} stopped: it reached its spending limit for this turn.`,
  structured: (agent: string) => `${agent} stopped: it could not produce the requested structured output.`,
  other: (agent: string) => `${agent} stopped: its last request failed. Open its terminal to check on it.`,
} as const

/** The one line a result gets, or null when the turn went well or the owner (or an interrupt) ended it. */
export function sdkStopLine(
  message: SdkMessage,
  agent: string,
  failureHint?: string,
  limit?: { hit?: UsageLimitHit; nowMs: number; zone?: string },
): string | null {
  if (message.type !== 'result') return null
  const result = message as unknown as SDKResultMessage
  if (terminalStatusFromResult(result, failureHint) !== 'failed') return null
  if (result.stop_reason === 'refusal') return title(agent, 'refusal')
  const is429 = 'api_error_status' in result && result.api_error_status === 429
  // A usage limit is told as one whatever the terminal reason: the CLI ends it as `api_error`, which is no "gave up after repeated API errors".
  if (is429 && isUsageLimit(result, limit?.hit))
    return SDK_STOP_LINE.usage(agent, limit?.hit, limit?.nowMs ?? 0, limit?.zone)
  // An explicit 429 is rate-limit evidence: a blocking_limit carrying it is a pause to wait out, not a full context window.
  if (is429 && result.terminal_reason === 'blocking_limit') return SDK_STOP_LINE.rate(agent)
  const text = terminalResultError(result.terminal_reason, failureHint)
  if (text !== undefined) return SDK_STOP_LINE.reason(agent, text)
  if (isOverloadedResult(result)) return SDK_STOP_LINE.overloaded(agent)
  if (result.subtype === 'success') {
    if (result.api_error_status !== 429) return SDK_STOP_LINE.other(agent)
    return isUsageLimit(result, limit?.hit)
      ? SDK_STOP_LINE.usage(agent, limit?.hit, limit?.nowMs ?? 0, limit?.zone)
      : SDK_STOP_LINE.rate(agent)
  }
  switch (result.subtype) {
    case 'error_max_turns':
      return SDK_STOP_LINE.maxTurns(agent)
    case 'error_max_budget_usd':
      return SDK_STOP_LINE.maxBudget(agent)
    case 'error_max_structured_output_retries':
      return SDK_STOP_LINE.structured(agent)
    default:
      return SDK_STOP_LINE.other(agent)
  }
}

/** A zero-turn task notification is a lifecycle acknowledgement, even during a foreground turn. */
export function emptyTaskNotification(m: SdkMessage): boolean {
  if (m.type !== 'result') return false
  const result = m as unknown as SDKResultMessage
  return (
    result.origin?.kind === 'task-notification' &&
    result.subtype === 'success' &&
    result.num_turns === 0 &&
    result.result === '' &&
    terminalStatusFromResult(result) === 'completed'
  )
}

/** The line the owner reads when Talos ends a child that went quiet while a message waited: nothing the owner did, and the message is delivered. */
export const steerSilenceLine = (agent: string): string =>
  `${agent} went quiet while your message was waiting, so Talos restarted its session to deliver it.`

/** The line the owner reads when a turn is ended because Claude's request went 10 minutes without an answer (request-watch.ts). */
export const requestSilenceLine = (agent: string): string =>
  `${agent}: Claude's request has had no answer for 10 minutes, so it was ended. Send again to retry.`

/** The line for a turn cut because a park's wait for it ran out (the pane engine's `turnCut` says the same, worker-notices.ts). */
export function turnCutLine(why: string): string {
  const verb = why === 'restart' || why === 'update' ? 'restart' : 'park'
  return `This thread's session was still in a turn when it had to ${verb}, and the turn ran past its time limit, so Talos cut it.`
}

/** What the owner reads when the live-session cap parks a thread: if it had a /loop or scheduled job (they live only in its session) they ended with it; otherwise nothing. */
export const capLoopLine = (agent: string, hadLoop: boolean): string | null =>
  hadLoop
    ? `${agent}'s /loop or scheduled job ended because Talos reached its live-session cap and parked this thread. Send a message to wake it, then start the loop again.`
    : null
