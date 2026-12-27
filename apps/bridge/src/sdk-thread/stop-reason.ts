// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts (resultUserFacingError, terminalResultError, terminalStatusFromResult), commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// Why an SDK thread's turn ended, read from the turn's own `result` message (subtype, terminal_reason, errors, api_error_status) and
// from nothing else: never from the transcript file. The words follow the pane stop line's rules (router/stop-reason-words.ts): the
// thread's name first, FIXED phrases only, and nothing from a result's text or errors is ever put in a line. A stream that ends with
// no result (a crash) has no result to read: it is the runner's exit path (childEnded), not this file.
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { scrubProblemText } from '@talos-app/protocol'
import { notSignedInLine } from '../other-agents/whose.ts'
import { turnCutSentence } from '../owner-words.ts'
import { isUsageLimit, resetClock, type UsageLimitHit, usageLimitWords } from '../router/stop-reason-words.ts'
import type { WorkerAsked } from '../worker-lifecycle/index.ts'
import type { SdkMessage, SdkThreadPort } from './port.ts'

type Terminal = SDKResultMessage['terminal_reason']

/** Exclude CLI-internal "[ede_diagnostic] ..." telemetry from error banners. */
export function resultUserFacingError(result: SDKResultMessage): string | undefined {
  const errors = 'errors' in result && Array.isArray(result.errors) ? result.errors : []
  if (result.subtype === 'success' && !result.is_error) {
    return undefined
  }
  return errors.find((error): error is string => typeof error === 'string' && !error.startsWith('[ede_diagnostic]'))
}

const CONTEXT_WINDOW_FULL_ERROR = 'This conversation got too long. Start a new thread to carry on.'

export function terminalResultError(reason: Terminal, failureHint?: string): string | undefined {
  switch (reason) {
    case 'api_error':
      return failureHint ?? "Claude's service kept returning an error. Send a message to carry on."
    case 'malformed_tool_use_exhausted':
      return 'Claude kept getting a step wrong, so it gave up. Send a message to carry on.'
    case 'budget_exhausted':
      return 'Claude used up its tokens for one turn. Send a message to carry on.'
    case 'structured_output_retry_exhausted':
      return "Claude couldn't put its answer in the form that was asked for."
    case 'tool_deferred_unavailable':
      return 'Claude was waiting to finish a step, but what it needed is gone. Send a message to carry on.'
    case 'turn_setup_failed':
      return "Claude couldn't get started on this. Send a message to carry on."
    case 'blocking_limit':
      // blocking_limit also means context exhaustion; only rate-limit evidence sets the hint.
      return failureHint ?? CONTEXT_WINDOW_FULL_ERROR
    case 'rapid_refill_breaker':
      return 'This conversation kept filling up, even after it was compacted. Start a new thread to carry on.'
    case 'prompt_too_long':
      return CONTEXT_WINDOW_FULL_ERROR
    case 'image_error':
      return "Claude couldn't read an image in this conversation. If it happens again, start a new thread."
    case 'model_error':
      return 'Claude ran into a problem while answering. Send a message to carry on.'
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
  refusal: (agent: string) =>
    `${agent} didn't answer: Claude's safeguards stopped your message. Write it differently, or send it again.`,
  overloaded: (agent: string) =>
    `${agent} stopped: Claude's servers are overloaded. That is usually temporary. Send a message to carry on.`,
  usage: (agent: string, hit: UsageLimitHit | undefined, nowMs: number, zone?: string) =>
    `${agent} stopped: ${usageLimitWords(hit, nowMs, zone)}`,
  rate: (agent: string) =>
    `${agent} stopped: Claude wants a short pause. Wait a minute, then send a message to carry on.`,
  maxTurns: (agent: string) =>
    `${agent} stopped: it reached the limit of steps for one turn. Send "go on" to have it carry on.`,
  maxBudget: (agent: string) => `${agent} stopped: it reached its spending limit for this turn.`,
  structured: (agent: string) => `${agent} stopped: it couldn't put its answer in the form that was asked for.`,
  other: (agent: string) => `${agent} stopped: its last request failed. Send a message to carry on.`,
} as const

/** Why a turn of another agent than Claude failed, as its driver says it (chatgpt/driver.ts): a fixed word, and when a used-up plan goes on (in seconds). */
export type AgentStop = {
  why: 'limit' | 'signed_out' | 'too_long' | 'busy' | 'unasked'
  resets_at?: number | undefined
}
function agentStopLine(s: AgentStop, agent: string, who: string, nowMs: number, zone?: string): string {
  switch (s.why) {
    case 'limit': {
      const at = s.resets_at === undefined ? undefined : resetClock(s.resets_at, nowMs, zone)
      const when = at ? `It resets ${at}; send a message here then.` : 'Send a message here later to carry on.'
      return `${who}'s limit is reached. ${when}`
    }
    case 'signed_out':
      return notSignedInLine(who)
    case 'too_long':
      return `${agent} stopped early. ${CONTEXT_WINDOW_FULL_ERROR}`
    case 'unasked':
      return `${who} did something without asking you first, so Talos stopped it. Look at what it changed before you write here again.`
    case 'busy':
      return `${agent} stopped: ${who} has too much to do right now. Send a message in a few minutes to carry on.`
  }
}

/** The one line a result gets, or null when the turn went well or the owner (or an interrupt) ended it. `who`: who answers in the thread. */
export function sdkStopLine(
  message: SdkMessage,
  agent: string,
  failureHint?: string,
  limit?: { hit?: UsageLimitHit; nowMs: number; zone?: string },
  who = 'Claude',
): string | null {
  if (message.type !== 'result') return null
  const result = message as unknown as SDKResultMessage
  if (terminalStatusFromResult(result, failureHint) !== 'failed') return null
  const other = (message as { agent_stop?: AgentStop }).agent_stop
  if (other) return agentStopLine(other, agent, who, limit?.nowMs ?? 0, limit?.zone)
  if (result.stop_reason === 'refusal') return SDK_STOP_LINE.refusal(agent)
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

/** The exact reason behind a stop line, for the log only: the line itself is in plain words. */
export function stopFacts(message: SdkMessage): Record<string, string> {
  const r: { [k: string]: unknown } = { ...message }
  // a failed request that ended as a "success" has its error where a reply would be
  const all = Array.isArray(r.errors) ? r.errors : r.is_error === true ? [r.result] : []
  const said = all.filter((e) => typeof e === 'string').join(' ')
  return {
    result: String(r.subtype),
    ...(r.terminal_reason ? { reason: String(r.terminal_reason) } : {}),
    ...(r.api_error_status ? { status: String(r.api_error_status) } : {}),
    ...(said ? { error: scrubProblemText(said) } : {}),
  }
}

/** The result's line for the thread; the reason behind it goes to the log. */
export function notedStop(
  audit: SdkThreadPort['audit'],
  thread: string,
  m: SdkMessage,
  agent: string,
  limit: Parameters<typeof sdkStopLine>[3],
  who: string,
): string | null {
  const line = sdkStopLine(m, agent, undefined, limit, who)
  if (line) audit('sdk_stop_said', { thread, ...stopFacts(m) })
  return line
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

/** The line the owner reads when a turn is ended because its agent's request went 10 minutes without an answer (request-watch.ts). */
export const requestSilenceLine = (agent: string, who = 'Claude'): string =>
  `${agent}: ${who} hadn't answered for 10 minutes, so this turn was ended. Some steps may already have run, so check before you ask again.`

/** The line for a turn cut because a park's wait for it ran out: the pane's own sentence, with no terminal to point at. */
export const turnCutLine = turnCutSentence

/** What the owner reads when the live-session cap parks a thread: if it had a /loop or scheduled job (they live only in its session) they ended with it; otherwise nothing. */
export const capLoopLine = (agent: string, hadLoop: boolean): string | null =>
  hadLoop
    ? `${agent}'s repeating or scheduled job ended, because too many threads were running and Talos put this one to sleep. Send a message to wake it, then ask for the job again.`
    : null

/** The same for the other ends the owner did not ask for: a park at the plan's limit (`cap` in runner.ts `park`) and changed settings. The next start brings some jobs back and not others, so the owner is told to ask. Null: no job, or an end with no line here. */
export const loopStoppedLine = (agent: string, why: WorkerAsked, hadLoop: boolean): string | null => {
  if (!hadLoop || (why !== 'cap' && why !== 'update')) return null
  const [because, next] =
    why === 'cap'
      ? ["your plan's usage limit is close and Talos put this thread to sleep", 'Once the limit resets, send']
      : ["this thread's settings changed and that needs a restart", 'Send']
  return `${agent}'s repeating or scheduled job stopped, because ${because}. ${next} a message here and ask if the job is still set up.`
}
