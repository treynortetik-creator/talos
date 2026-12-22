// One thread's record in the SDK thread runner (runner.ts): its state, its entry, its query and input, and the timers and flags a start,
// a turn and an end keep. Kept apart so the runner stays within its size budget.

import { WORKER_TIMING, type WorkerEntryT, type WorkerThread } from '@talos-app/protocol'
import type { UsageLimitHit } from '../router/stop-reason-words.ts'
import { type LaunchDebounce, NO_CHANGE_PENDING, type WorkerAsked } from '../worker-lifecycle/index.ts'
import { createToolAsks, type ToolAskSink, type ToolAsks } from './can-use-tool.ts'
import type { SdkInput } from './input.ts'
import type { Clock, RewindResult, SdkMessage, SdkQuery, StoredSdk } from './port.ts'
import type { TurnRecord } from './rerun.ts'
import { isoOf, SDK_HOLD_S } from './runner-util.ts'
import { SlashReply } from './slash-reply.ts'
import type { StartDiag } from './start-diag.ts'
import { type SdkState, stateFromFile } from './states.ts'
import { clearMoves, noSteer, releaseSteer, type SteerState } from './steer.ts'
import type { TurnSeen } from './unclaimed.ts'

export type Rec = {
  id: string
  state: SdkState
  entry: WorkerEntryT
  rewindResult: RewindResult | undefined
  q: SdkQuery | null
  input: SdkInput | null
  /** The child's process (its pid is its group's id) and its start time, from the spawn until its group is proved gone; null: none. */
  child: { pid: number; start: string } | null
  /** What the child's stderr and exit say, from the spawn on (start-diag.ts): the reason a start failed is in it. */
  diag?: StartDiag
  /** The group's end that is under way (shared by every caller that waits for it). */
  reaping: Promise<boolean> | null
  /** The child's generation: what a child that was replaced or let go says afterwards is ignored. */
  gen: number
  /** A message is waiting for a pointer (the turn that is running will be followed by one); kept across a park, a stop and a restart. */
  owed: boolean
  /** A park the owner or the cap asked for while a turn runs: carried out when it ends. */
  parkAfterTurn: 'owner' | 'cap' | 'restart' | 'update' | null
  launchChange: LaunchDebounce
  ending: { asked: WorkerAsked; endAs: 'parked' | 'off'; done: Promise<void>; finish: () => void } | null
  parkWait: { timer: unknown; deadline: number } | null
  idleTimer: unknown
  /** The session's own cron jobs (/loop, CronCreate) as the last Stop hook reported them: while any is live, an idle session is not parked (they live only in the child). */
  hasCrons: boolean
  holdTimer: unknown
  holdSince: number | null
  /** What held the last start that was held, or kept the conversation a fresh start could not set aside. */
  holdWhy: string | null
  /** While the thread has left `sdk` and this runner still ends its turn: when the hold ends (ms), in the file for the router (R2-1). */
  switchingUntil: number | null
  /** The pointer turn that runs: has it called a tool, and is it a re-run (rerun.ts). Kept in the file, so a restart knows. */
  turn: TurnRecord | null
  /** The next pointer is the re-run of a cut turn. */
  rerunNext: boolean
  resumeTimer: unknown
  /** The wait before the next start of a thread that failed to start (start-retry.ts), the tries made since the last good start, and a retry that is starting now. */
  retryTimer: unknown
  /** The request watch (request-watch.ts): the wait for Claude's answer, and the latest `api_retry` the turn saw. */
  requestTimer: unknown
  requestRetryTimer: unknown
  requestRetry: { attempts: number; status: number | null } | null
  retryTries: number
  /** A start is under way, from whoever asked (start-retry.ts `guardedBegin`). */
  beginning: boolean
  /** The failure the thread is in can clear by itself: kept in the file, so a restart arms the retry again. */
  retryable: boolean
  exitedTold: boolean
  /** The tools the turn that runs has called so far, and whether it is the one a pointer started (unclaimed.ts). */
  seen: TurnSeen
  pointerTurn: boolean
  /** The plan limit a rejected event named, kept past the turn (the CLI sends it once; later results still need its reset): unclaimed.ts. */
  lastLimit?: UsageLimitHit
  /** The turn the owner stopped (its `turn_started_at`): its result is not judged as a lost message (owner-stop.ts). */
  stoppedTurn?: string
  lastTurnStart: number
  /** The command names the init message listed (the fallback when the live query cannot be asked, slash.ts). */
  initCommands: string[]
  /** The tool asks that wait for the owner (can-use-tool.ts). */
  asks: ToolAsks
  /** Catches the CLI's own answer to the command typed into this session (slash-reply.ts). */
  reply: SlashReply
  /** The permission mode the child was started in. */
  reportedMode?: string
  mode: string | undefined
  /** A message steered into the running turn and not yet taken, and the uuids sent to this child (steer.ts). */
  steer: SteerState
}

/** A fresh record: nothing running, no timers, no turn. */
export function makeRec(id: string, entry: WorkerEntryT, state: SdkState, start: string | null, asks: ToolAsks): Rec {
  const rec: Rec = {
    id,
    state,
    entry,
    rewindResult: undefined,
    q: null,
    input: null,
    // a pid the file still names whose group could not be ended: the next start ends it first
    child: entry.pane_pid > 0 && start ? { pid: entry.pane_pid, start } : null,
    reaping: null,
    gen: 0,
    owed: false,
    lastTurnStart: Date.parse(entry.turn_started_at ?? entry.last_turn_at ?? '') || 0,
    parkAfterTurn: null,
    launchChange: NO_CHANGE_PENDING,
    ending: null,
    parkWait: null,
    idleTimer: null,
    hasCrons: false,
    holdTimer: null,
    holdSince: null,
    holdWhy: null,
    switchingUntil: null,
    turn: null,
    rerunNext: false,
    resumeTimer: null,
    retryTimer: null,
    requestTimer: null,
    requestRetryTimer: null,
    requestRetry: null,
    retryTries: 0,
    beginning: false,
    retryable: false,
    exitedTold: false,
    seen: { tools: [] },
    pointerTurn: false,
    initCommands: [],
    asks,
    reply: new SlashReply(undefined, () => rec.q),
    mode: undefined,
    steer: noSteer(),
  }
  return rec
}

/** As on the pane, repeated taps may shorten an existing wait but never extend it. */
export function deferPark(rec: Rec, why: NonNullable<Rec['parkAfterTurn']>, clock: Clock, expire: () => void): void {
  if (rec.parkAfterTurn !== 'restart') rec.parkAfterTurn = why
  clearMoves(rec, clock) // a session that is going to park moves nothing to the background
  const limit =
    why === 'cap' || why === 'update'
      ? WORKER_TIMING.turn_wait_cap_s
      : Math.min(WORKER_TIMING.turn_wait_cap_s, WORKER_TIMING.owner_stop_s)
  const ms = limit * 1000
  const deadline = clock.now() + ms
  if (rec.parkWait && rec.parkWait.deadline <= deadline) return
  clearParkWait(rec, clock)
  rec.parkWait = { deadline, timer: clock.setTimeout(expire, ms) }
}

export function clearParkWait(rec: Rec, clock: Clock): void {
  if (rec.parkWait) clock.clearTimeout(rec.parkWait.timer)
  rec.parkWait = null
}

/** One thread's tool asks (can-use-tool.ts), reading its record through `recs` as it is at the time of each ask. */
export function recAsks(
  recs: ReadonlyMap<string, Rec>,
  id: string,
  sink: ToolAskSink | undefined,
  talosHome: string,
  save: (rec: Rec) => void,
): ToolAsks {
  return createToolAsks(
    sink,
    id,
    // A held steer can keep the runner running between the result and the next turn’s first frame.
    () => {
      const r = recs.get(id)
      return !!r?.q && r.state === 'running' && !!r.entry.turn_started_at
    },
    {
      cwd: () => recs.get(id)?.entry.cwd ?? '',
      mode: () => recs.get(id)?.mode,
      setMode: (m) => {
        const r = recs.get(id)
        if (r) {
          r.mode = m
          delete r.reportedMode // wait for the child to confirm the mode update
          save(r)
        }
      },
      talosHome,
    },
  )
}

/** The entry of a thread's session before it has ever started. */
export function freshEntry(thread: WorkerThread): WorkerEntryT {
  return {
    state: 'off',
    session_id: null,
    previous_ids: [],
    tmux: `t-${thread.id}`,
    pane_pid: 0,
    cwd: thread.cwd,
    model: thread.model,
    started_at: null,
    last_turn_at: null,
    parked_at: null,
    restarts: [],
    error: null,
    runtime: 'sdk',
  }
}

/** The phone names a turn by its start stamp, including when two turns start in one millisecond. */
export function turnStamp(rec: Rec, now: number): string {
  rec.lastTurnStart = Math.max(now, rec.lastTurnStart + 1)
  return new Date(rec.lastTurnStart).toISOString()
}

/** A turn that begins on the child's own (the steer's, after a held result): a fresh record, no tools yet, not a re-run, and its own start time. */
export function openTurn(rec: Rec, at: string): void {
  rec.turn = { tools: false, rerun: false }
  rec.entry = { ...rec.entry, turn_started_at: at, last_active_at: at }
}

/** `stopped_why` for an end that was asked for: the cap, the idle limit and Talos's own silence end are their own; a stop says none; the rest is the owner's. */
export function stoppedWhyOf(asked: WorkerAsked): WorkerEntryT['stopped_why'] {
  return asked === 'stop' ? null : asked === 'cap' || asked === 'idle' || asked === 'steer_silence' ? asked : 'owner'
}

/** The child's group is gone: the entry no longer names a pid. */
export function forgetChild(rec: Rec): void {
  rec.child = null
  rec.reaping = null
  rec.entry = { ...rec.entry, pane_pid: 0 }
}

/** Lets go of a child that never came up. */
export function dropChild(rec: Rec): void {
  rec.gen++
  try {
    rec.input?.end()
    rec.q?.close()
  } catch {
    // already closed
  }
  rec.q = null
  rec.input = null
}

export function clearTimer(
  rec: Rec,
  clock: Clock,
  k: 'idleTimer' | 'holdTimer' | 'resumeTimer' | 'retryTimer' | 'requestTimer' | 'requestRetryTimer',
): void {
  if (rec[k] !== null) clock.clearTimeout(rec[k])
  rec[k] = null
}

export function clearTimers(rec: Rec, clock: Clock): void {
  clock.clearTimeout(rec.steer.timer)
  rec.steer.timer = null
  clearMoves(rec, clock)
  clearParkWait(rec, clock)
  clearTimer(rec, clock, 'idleTimer')
  clearTimer(rec, clock, 'holdTimer')
  clearTimer(rec, clock, 'resumeTimer')
  clearTimer(rec, clock, 'retryTimer')
  clearTimer(rec, clock, 'requestTimer')
  clearTimer(rec, clock, 'requestRetryTimer')
  rec.requestRetry = null
}

export function recordFailure(rec: Rec, clock: Clock, code: string, detail: string, keepOwed: boolean): void {
  dropChild(rec)
  clearTimers(rec, clock)
  releaseSteer(rec, clock)
  if (!keepOwed) {
    rec.owed = false
    rec.rerunNext = false
  }
  rec.turn = null
  rec.holdSince = null // a failed start waits for nothing: the next hold is timed from its own start
  rec.entry = {
    ...rec.entry,
    error: { code: code as 'start_failed', detail, at: isoOf(clock.now()) },
    turn_started_at: null,
  }
}

export function restoreRec(rec: Rec, s: StoredSdk): void {
  rec.rewindResult = s.rewindResult
  rec.switchingUntil = s.switchingUntil ?? null
  rec.owed = s.owed // on every path (an old group that will not end too): a later save must not drop the message
  rec.rerunNext = s.owed && s.rerunNext === true
  rec.retryable = rec.state === 'failed' && s.retryable === true
  rec.holdSince = s.owed ? (s.holdSince ?? null) : null // nothing owed, nothing waiting: an old stamp is dropped
  if (s.owed && rec.switchingUntil !== null) rec.holdSince = rec.switchingUntil - SDK_HOLD_S * 1000 // the pane wait ends with the stamp
  rec.turn = stateFromFile(s.entry.state) === 'running' ? (s.turn ?? null) : null // by the file: a stuck group forces `failed`
}

/** Only the current query's stream reaches here. An init without a recognised mode clears the previous report. */
export function recordReportedMode(rec: Rec, m: SdkMessage): boolean {
  if (m.type !== 'system' || (m.subtype !== 'init' && m.subtype !== 'status')) return false
  if (m.subtype === 'status' && !('permissionMode' in m)) return false
  const mode = 'permissionMode' in m && typeof m.permissionMode === 'string' ? m.permissionMode : undefined
  if (mode) rec.mode = mode
  if (rec.reportedMode === mode) return false
  if (mode) rec.reportedMode = mode
  else delete rec.reportedMode
  return true
}
