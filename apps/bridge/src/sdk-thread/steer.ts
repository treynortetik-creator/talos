// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
//
// Steering: an owner message that arrives while a turn runs goes into that turn as a priority user message with a uuid (T3's
// makeClaudeUserMessage, isClaudePromptUuid and claudeEchoedPromptUuids; the Effect plumbing is plain code here). Claude echoes the uuid
// once it takes the message: it is named in a result's `user_message_uuid(s)` (the CLI is not asked to replay user messages). The SDK
// reads a pushed message at once, so a steer the turn did not fold in is run by the CLI as its own next turn after that turn's result:
// the result is HELD (the turn stays open, nothing is owed) and that turn's result, which names the uuid, ends it (T3's heldResult).
// Only when the steer is dropped (a cancelled, discarded or refused lifecycle frame), the held turn gets no answer in time, the result
// is not a completed one or the child ends, is the message owed again: the next pointer carries it. The message itself lives in the
// hub's inbox, the pointer only says "read your inbox". The state is on the thread's record (rec.ts); a new child starts with none.
import { randomUUID } from 'node:crypto'
import type { SDKResultMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SdkInput } from './input.ts'
import { userText } from './input.ts'
import type { SdkMessage } from './port.ts'
import type { Rec } from './rec.ts'
import { terminalStatusFromResult } from './stop-reason.ts'

/** What the record keeps of steering. `after`: a message came while the steer was in flight (still owed once the steer is taken). `held`: a result is held for the steer's own turn; `started`: that turn has begun (its first frame came), so the silence bound is off: it is an ordinary turn. */
export type SteerState = {
  maintenance: boolean
  pending: string | null
  after: boolean
  held: boolean
  started: boolean
  timer: unknown
  /** The delayed moves to the background, by tool call id (timer handles), and the tools already moved for this steer; `read`: the CLI has taken the steer (steer-move.ts). */
  moves: Map<string, unknown>
  moved: Set<string>
  read: boolean
}
export const noSteer = (): SteerState => ({
  maintenance: false,
  pending: null,
  after: false,
  held: false,
  started: false,
  timer: null,
  moves: new Map(),
  moved: new Set(),
  read: false,
})

/** How long a held result waits for the steer's own turn to start answering before the message is owed again (ms). */
export const STEER_HELD_MS = 120_000

/** The seat of a record that steering reads and writes. */
export type SteerSeat = { gen: number; input: SdkInput | null; owed: boolean; pointerTurn: boolean; steer: SteerState }

export function isPromptUuid(value: string): value is NonNullable<SDKUserMessage['uuid']> {
  return /^[^-]+-[^-]+-[^-]+-[^-]+-[^-]+$/.test(value)
}

/** One plain text message that goes ahead of what waits: "next" is the next thing Claude reads, without cancelling the tool in flight. */
export function steerMessage(text: string, uuid: NonNullable<SDKUserMessage['uuid']>): SDKUserMessage {
  return { ...userText(text), priority: 'next', uuid }
}

/** The prompt uuids a message says it answers (a result's `user_message_uuid(s)`). */
export function echoedUuids(m: unknown): string[] {
  const o = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>
  if (Array.isArray(o.user_message_uuids)) return o.user_message_uuids.filter((u): u is string => typeof u === 'string')
  return typeof o.user_message_uuid === 'string' ? [o.user_message_uuid] : []
}

/**
 * A message arrives while the turn runs. A steer in flight only notes it (`after`); otherwise, with nothing owed, the pointer text goes
 * into the turn as a steer and the message is owed until Claude names the steer's uuid. False: nothing was sent (the caller owes it).
 */
export function steerInto(rec: SteerSeat, text: string, newUuid: () => string = randomUUID): boolean {
  if (rec.steer.maintenance) return false
  if (rec.steer.pending !== null) {
    rec.steer.after = true
    return false
  }
  const uuid = newUuid()
  if (rec.owed || !rec.input || rec.input.ended || !isPromptUuid(uuid) || !rec.input.push(steerMessage(text, uuid)))
    return false
  rec.steer.pending = uuid
  rec.owed = true // until Claude names the uuid, the message is owed: a stop, a crash or a drop leaves it for the next pointer
  return true
}

/** Every delayed move of this steer is called off. */
export function clearMoves(rec: SteerSeat, clock: { clearTimeout(t: unknown): void }): void {
  for (const h of rec.steer.moves.values()) clock.clearTimeout(h)
  rec.steer.moves.clear()
}

/** The steer is let go (dropped, answered too late, or the turn ended another way): the message stays owed, the held result is no longer held. */
export function releaseSteer(rec: SteerSeat, clock: { clearTimeout(t: unknown): void }): void {
  clock.clearTimeout(rec.steer.timer)
  clearMoves(rec, clock)
  rec.steer = noSteer()
}

/** What one message from the child says about the steer: `changed` when the record needs saving, `dropped` when a held result lost its steer. */
export function steerEcho<R extends SteerSeat>(
  rec: R,
  m: SdkMessage,
  clock: SteerClock,
  late: (rec: R) => void,
): { changed: boolean; dropped: boolean; started: boolean } {
  const o = m as Record<string, unknown>
  const none = { changed: false, dropped: false, started: false }
  if (m.parent_tool_use_id != null) return none
  const p = rec.steer.pending
  if (p === null) return none
  const names = echoedUuids(m).includes(p)
  let started = false
  if (rec.steer.held && !rec.steer.started) {
    // the steer's own turn begins with its first assistant, user or stream frame, or with an earlier frame that names it (the CLI's `init`
    // does): from there it is an ordinary turn (a long tool call, an open approval) and the bound is off. Before it, other root frames
    // re-arm the bound: it counts silence, not slow work.
    started = m.type === 'assistant' || m.type === 'user' || m.type === 'stream_event' || (names && m.type !== 'result')
    if (started) {
      clock.clearTimeout(rec.steer.timer)
      rec.steer.started = true
    } else armHeld(rec, clock, late)
  }
  if (
    m.type === 'command_lifecycle' &&
    o.command_uuid === p &&
    /^(cancelled|discarded|refused)$/.test(String(o.state))
  ) {
    const held = rec.steer.held // the steer was removed unread: still owed, the next pointer carries it
    rec.owed = true
    releaseSteer(rec, clock)
    return { changed: true, dropped: held, started: false }
  }
  if (!names) return { ...none, changed: started, started }
  // taken: this turn folded it in, or the turn the CLI ran for it answers. A message that came after it is still owed.
  const after = rec.steer.after
  releaseSteer(rec, clock)
  rec.owed = after
  rec.pointerTurn = true // the turn is one a pointer would have started: it has to open the inbox
  return { changed: true, dropped: false, started } // a first frame that also names the uuid still starts that turn (it is opened and saved)
}

/** Is this the result of a turn a background job's end started (its origin is the task notification)? */
export const fromJob = (m: SdkMessage): boolean =>
  (m as { origin?: { kind?: unknown } }).origin?.kind === 'task-notification'

/** A root frame that names the message that opened our turn: Claude has taken it, so the turn that runs is ours and its result ends it, also a failed one that names nothing. */
export function noteTaken(rec: { sentUuid: string | null }, m: SdkMessage): void {
  if (rec.sentUuid !== null && m.parent_tool_use_id == null && echoedUuids(m).includes(rec.sentUuid))
    rec.sentUuid = null
}

/**
 * The result of a turn a background job started, while the message that opened our turn still waits in the CLI's queue (no frame has
 * named it, `noteTaken`): the CLI runs that message next, so this result ends nothing of ours. SDK Main has the same rule (supervisor/main-sdk.ts).
 */
export function jobResult(rec: { sentUuid: string | null }, m: SdkMessage): boolean {
  return rec.sentUuid !== null && fromJob(m)
}

/** A job's turn ended while the steer still waits for its own: its frames looked like the steer's start, so the steer is held and owed again. */
export function holdAgain<R extends SteerSeat & Pick<Rec, 'turn' | 'entry'>>(
  rec: R,
  clock: SteerClock,
  late: (rec: R) => void,
): void {
  rec.turn = null
  rec.entry = { ...rec.entry, turn_started_at: null }
  rec.steer.started = false
  rec.owed = true
  armHeld(rec, clock, late)
}

/**
 * Only a completed, echoing result (or a background job's, which has no message to name) can wait for the queued steer. On failure the native queue may still contain it:
 * retire that query before delivering the unread message again.
 */
export function steerResult<R extends SteerSeat>(
  rec: R,
  m: SdkMessage,
  clock: SteerClock,
  late: (rec: R) => void,
  ending: boolean,
): 'finish' | 'hold' | 'restart' {
  rec.steer.maintenance = false
  if (rec.steer.pending === null) return 'finish'
  if (ending && rec.steer.started) rec.owed = rec.steer.after
  const completed = terminalStatusFromResult(m as unknown as SDKResultMessage) === 'completed'
  if (!rec.steer.held && completed && (echoedUuids(m).length > 0 || fromJob(m)) && !ending) {
    rec.steer.held = true
    armHeld(rec, clock, late)
    return 'hold'
  }
  releaseSteer(rec, clock)
  return !completed && !ending && rec.owed ? 'restart' : 'finish'
}

export type SteerClock = { setTimeout(f: () => void, ms: number): unknown; clearTimeout(t: unknown): void }

/** The held result waits this long without a word from the child; then `late` runs (unless the child was replaced or the steer settled). */
function armHeld<R extends SteerSeat>(rec: R, clock: SteerClock, late: (rec: R) => void): void {
  const gen = rec.gen
  clock.clearTimeout(rec.steer.timer)
  rec.steer.timer = clock.setTimeout(() => {
    if (rec.gen === gen && rec.steer.held && !rec.steer.started) late(rec)
  }, STEER_HELD_MS)
}
