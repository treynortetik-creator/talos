// Adapted from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit 5dea97de (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
//
// The request watch (issue 1661). A turn whose Claude request gets no answer, or keeps being retried, must not show as running until
// the owner presses Stop. T3's rule: the budget is silence since the latest attempt, so each `api_retry` throws the old wait away and
// starts a whole new one (the retry's own delay is not added), and a wait that ran out acts only if its attempt is still the latest.
// Two waits, as in T3: the unanswered wait (the turn's start, the status `requesting`) and the retry wait (`api_retry`), each with its
// own clearing rule below. When one runs out, the runner ends the turn the way the owner's Stop does (owner-stop.ts).

import type { OwnerStopHow, OwnerStopResult } from './owner-stop.ts'
import type { Clock, SdkMessage } from './port.ts'
import { clearTimer, type Rec } from './rec.ts'
import { requestSilenceLine } from './stop-reason.ts'

/** How long a request may go without an answer, or between two retries, before the turn is ended (ms). */
export const REQUEST_SILENCE_MS = 10 * 60_000

export type RequestSignal = 'arm' | 'clear' | null

/**
 * The unanswered wait (T3's unansweredRequestWatch): armed by the turn's start (set by the runner) and by the status `requesting`, and
 * cleared by any frame of the session itself (a hook's frames count: a long hook is not a hung request), except task bookkeeping,
 * which background tasks of earlier turns keep sending. A task start at depth 1 or with no depth is the root's own, so it clears.
 * Differs from T3 in one place: `init` clears nothing, since the turn's start arms before the CLI says init.
 */
export function requestSignal(m: SdkMessage): RequestSignal {
  if (m.parent_tool_use_id != null) return null
  if (m.type === 'system') {
    if (m.subtype === 'init') return null
    if (m.subtype === 'status' && m.status === 'requesting') return 'arm'
    if (typeof m.subtype === 'string' && m.subtype.startsWith('task_'))
      return m.subtype === 'task_started' && (typeof m.spawn_depth === 'number' ? m.spawn_depth : 1) <= 1
        ? 'clear'
        : null
  }
  return 'clear'
}

/**
 * The retry wait (T3's providerRetries): armed and restarted by every `api_retry`, a subagent's too, and cleared only when Claude starts
 * answering: a streamed message start or an assistant frame that is not the CLI's own `<synthetic>` notice, from the root or a subagent.
 * A rate-limit event, tool progress, a user frame or another status is not an answer. A result ends the turn, so it clears too.
 */
export function retrySignal(m: SdkMessage): 'retry' | 'clear' | null {
  if (m.type === 'system') return m.subtype === 'api_retry' ? 'retry' : null
  if (m.type === 'result') return 'clear'
  if (m.type === 'stream_event')
    return (m.event as { type?: unknown } | undefined)?.type === 'message_start' ? 'clear' : null
  if (m.type === 'assistant')
    return (m.message as { model?: unknown } | undefined)?.model === '<synthetic>' ? null : 'clear'
  return null
}

/** Why the wait ran out: the request never answered, or the CLI kept retrying it. */
export type RequestWhy = 'unanswered' | 'retrying'
export type RequestFire = (rec: Rec, why: RequestWhy, attempts: number, status: number | null) => void

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)

/**
 * The root's tool calls that have no result yet, per session. While the root waits on a tool or an owner's card it has no request in
 * flight, so a retry that runs out then is a subagent's, and ending the turn would cut the tool and withdraw the card.
 */
const openTools = new WeakMap<Rec, { open: Map<string, OpenTool>; message: string | null }>()

/** One root tool call with no result yet: its name, whether it was started in the background, and when its call was first seen (ms). */
export type OpenTool = { name: string; background: boolean; at: number }

/** The root's tool calls that have no result yet, in the order they came (steer-move.ts reads them). */
export function openRootTools(rec: Rec): ReadonlyMap<string, OpenTool> {
  return openTools.get(rec)?.open ?? new Map()
}

/**
 * A tool call that never gets its result (a stream that failed mid-response, a refusal fallback whose leg was retracted) must not block
 * for the rest of the turn: the root sends its next request only once every result is in, so its next message start, or an assistant frame
 * with a new message id, closes whatever was open. Not the status `requesting`: it carries no parent id and could be a subagent's.
 */
function trackRootTools(rec: Rec, m: SdkMessage, now: number): void {
  if (m.parent_tool_use_id != null) return
  const state = openTools.get(rec) ?? { open: new Map<string, OpenTool>(), message: null }
  openTools.set(rec, state)
  if (m.type === 'stream_event' && (m.event as { type?: unknown } | undefined)?.type === 'message_start')
    state.open.clear()
  const msg = m.message as { content?: unknown; id?: unknown; model?: unknown } | undefined
  if (m.type === 'assistant' && msg?.model !== '<synthetic>' && typeof msg?.id === 'string') {
    if (state.message !== null && msg.id !== state.message) state.open.clear()
    state.message = msg.id
  }
  if (!Array.isArray(msg?.content) || (m.type !== 'assistant' && m.type !== 'user')) return
  for (const b of msg.content as Array<Record<string, unknown>>) {
    if (m.type === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string' && !state.open.has(b.id)) {
      const input = b.input as { run_in_background?: unknown } | null | undefined
      state.open.set(b.id, {
        name: typeof b.name === 'string' ? b.name : '',
        background: input?.run_in_background === true,
        at: now,
      })
    }
    if (m.type === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string')
      state.open.delete(b.tool_use_id)
  }
}

const rootBusy = (rec: Rec): boolean => (openTools.get(rec)?.open.size ?? 0) > 0 || rec.asks.ownPending() > 0

type WatchKey = 'requestTimer' | 'requestRetryTimer'

/** (Re)starts one wait for the turn that runs now. Nothing is armed for a session that is not in a turn, is ending, or whose turn the owner stopped. */
function arm(rec: Rec, clock: Clock, fire: RequestFire, key: WatchKey): void {
  clearTimer(rec, clock, key)
  const turn = rec.entry.turn_started_at
  if (rec.state !== 'running' || rec.ending || rec.stoppedTurn === turn) return
  const gen = rec.gen
  rec[key] = clock.setTimeout(() => {
    rec[key] = null
    if (rec.gen !== gen || rec.state !== 'running' || rec.entry.turn_started_at !== turn) return
    if (rec.stoppedTurn === turn || rec.ending || !rec.q) return
    if (key === 'requestRetryTimer' && rootBusy(rec)) {
      // Dropped, not re-armed: the retry was a subagent's. When the tool closes, the root's next request arms the unanswered wait (status
      // `requesting`) and a retry of its own sends a new `api_retry`; a deadline kept from before would cut the turn the moment a long tool ended.
      rec.requestRetry = null
      return
    }
    const r = key === 'requestRetryTimer' ? rec.requestRetry : null
    fire(rec, r ? 'retrying' : 'unanswered', r?.attempts ?? 0, r?.status ?? null)
  }, REQUEST_SILENCE_MS)
}

/** A turn begins: no retry is known yet, and the unanswered wait starts. */
export function startRequestWatch(rec: Rec, clock: Clock, fire: RequestFire): void {
  clearTimer(rec, clock, 'requestRetryTimer')
  rec.requestRetry = null
  openTools.delete(rec)
  arm(rec, clock, fire, 'requestTimer')
}

/** Neither wait is pending and no retry is remembered. */
export function clearRequestWatch(rec: Rec, clock: Clock): void {
  clearTimer(rec, clock, 'requestTimer')
  clearTimer(rec, clock, 'requestRetryTimer')
  rec.requestRetry = null
  openTools.delete(rec)
}

/** Applies one frame of the session to both waits. The runner hands it every frame, a subagent's too: only the retry wait reads those. */
export function noteRequestFrame(rec: Rec, m: SdkMessage, clock: Clock, fire: RequestFire): void {
  trackRootTools(rec, m, clock.now())
  if (m.type === 'result') openTools.delete(rec) // the turn is over: nothing it opened stays open
  const r = retrySignal(m)
  if (r === 'clear') {
    clearTimer(rec, clock, 'requestRetryTimer')
    rec.requestRetry = null
  } else if (r === 'retry') {
    const status = typeof m.error_status === 'number' && Number.isInteger(m.error_status) ? m.error_status : null
    rec.requestRetry = { attempts: count(m.attempt), status }
    arm(rec, clock, fire, 'requestRetryTimer')
  }
  const s = requestSignal(m)
  if (s === 'clear') clearTimer(rec, clock, 'requestTimer')
  else if (s === 'arm') arm(rec, clock, fire, 'requestTimer')
}

export type RequestFireDeps = {
  audit(event: string, fields: Record<string, string>): void
  /** The thread's name for the owner's line (its id when it has none). */
  name(thread: string): string
  /** The agent that did not answer (other-agents/agents.ts). */
  who(rec: Rec): string
  /** The owner's Stop path (owner-stop.ts) for this turn. */
  stop(rec: Rec, turn: string, how: OwnerStopHow): Promise<OwnerStopResult>
}

/**
 * What happens when the wait runs out: audited, then the turn is ended as the owner's Stop ends it, with its own line and no late-stop
 * line. A steer that waited stays owed (the next start delivers it once); `rec.owed` is otherwise left as it is: a message that
 * came during the hung turn must still be pointed, and the hung turn's own pointer cleared its own debt when it was typed.
 */
export function requestFire(d: RequestFireDeps): RequestFire {
  return (rec, why, attempts, status) => {
    d.audit('sdk_request_unanswered', {
      thread: rec.id,
      why,
      attempts: String(attempts),
      status: String(status ?? 'none'),
    })
    const steerWaits = rec.steer.pending !== null
    const words = requestSilenceLine(d.name(rec.id), d.who(rec))
    void d.stop(rec, rec.entry.turn_started_at ?? '', { words, keepSteer: steerWaits }).catch(() => undefined)
  }
}
