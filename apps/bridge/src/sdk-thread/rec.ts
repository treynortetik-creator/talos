// One thread's record in the SDK thread runner (runner.ts): its state, its entry, its query and input, and the timers and flags a start,
// a turn and an end keep. Kept apart so the runner stays within its size budget.

import { AbsolutePath, type FleetModeT, WORKER_TIMING, type WorkerEntryT, type WorkerThread } from '@talos-app/protocol'
import { paths } from '../config.ts'
import { isNarrower, parseFleetMode } from '../peer/fleet-mode.ts'
import type { UsageLimitHit } from '../router/stop-reason-words.ts'
import type { MainLastReply } from '../supervisor/main-last-reply.ts'
import { type LaunchDebounce, NO_CHANGE_PENDING, SDK_HOLD_S, type WorkerAsked } from '../worker-lifecycle/index.ts'
import { helperRuns } from './background-tasks.ts'
import { createToolAsks, type ToolAskSink, type ToolAsks } from './can-use-tool.ts'
import type { OwnTimer } from './cron-hook.ts'
import { saysFolderGone } from './folder-gone.ts'
import { settingsFileFor } from './host-gate.ts'
import type { SdkInput } from './input.ts'
import type { McpSkip } from './mcp-stall.ts'
import { askRuleSettings, closedFolders, mainModeNow } from './no-card.ts'
import { changedFrom, outsideModeLine } from './outside-mode.ts'
import type { Clock, RewindResult, SdkMessage, SdkQuery, StoredSdk } from './port.ts'
import type { RemoteControl } from './remote-control.ts'
import { askInstead, forgetCut, type TurnRecord } from './rerun.ts'
import { isoOf } from './runner-util.ts'
import { SlashReply } from './slash-reply.ts'
import type { StartDiag } from './start-diag.ts'
import { FILE_STATE, type SdkState, stateFromFile } from './states.ts'
import { clearMoves, noSteer, releaseSteer, type SteerState } from './steer.ts'
import type { TurnSeen } from './unclaimed.ts'
import { settleWarm, type Warm } from './warm.ts'

/**
 * The entry's own words for a conversation: its id, the ids before it, the folder it ran in and the launch record there (named, even when
 * none: put back, it replaces the other folder's record), and whether that folder was written down at all.
 */
export type Conversation = Pick<WorkerEntryT, 'previous_ids' | 'cwd' | 'launched'> & {
  session_id: string
  folderUnknown: boolean
  /** Whose conversation it is, when not Claude's. */
  agent?: string
}

export type Rec = {
  id: string
  state: SdkState
  entry: WorkerEntryT
  /** The agent whose process and conversation `entry` names; null: Claude (other-agents/agents.ts). */
  agent: string | null
  /** The turn's last words were posted, as the agent did not answer through `reply`: nothing is owed for it. */
  textPosted: boolean
  rewindResult: RewindResult | undefined
  /** The entry's conversation ran in a folder nobody wrote down (a hand-over without one): its `cwd` does not say where. */
  folderUnknown: boolean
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
  /** The one-shots among them: one set in work asked aloud carries that on (handsfree/spoken-turns.ts). Undefined: none named since the child started. */
  timers: OwnTimer[] | undefined
  /** Remote Control of this chat; wanted, an idle session is not parked and takes no slot while it rests. */
  remote: RemoteControl | null
  holdTimer: unknown
  /** When the wait of a start that is held began, whoever asked first. */
  holdSince: number | null
  /** When the newest message for a session that was not up came (ms): a wait for a free slot is timed from it when it is the later one. */
  messageAt: number | null
  /** What held the last start that was held, or kept the conversation a fresh start could not set aside. */
  holdWhy: string | null
  /** The control that asked for the start that waits (held-start.ts), until a session is up or the wait is over. */
  startAsked: 'resume' | 'restart' | 'fresh' | null
  /** A park cancelled the start of the message still owed (held-start.ts): no bridge starts for it until the next ask. Kept in the file. */
  startCancelled: boolean
  /** While the thread has left `sdk` and this runner still ends its turn: when the hold ends (ms), in the file for the router (R2-1). */
  switchingUntil: number | null
  /** The pointer turn that runs: has it called a tool, and is it a re-run (rerun.ts). Kept in the file, so a restart knows. */
  turn: TurnRecord | null
  /** The next pointer is the re-run of a cut turn. */
  rerunNext: boolean
  /** With `rerunNext`: when the cut turn began, the id a Stop pressed during the cut names it by. Kept in the file. */
  rerunOf?: string | undefined
  /** The background work the last bridge's end cut off, until the thread was told (lost-work.ts). Kept in the file. */
  lostWork: string[]
  /** When the plan's limit it was last parked for resets (ms). Kept in the file. */
  limitUntil: number | null
  /** When it was last woken for that (ms). Kept in the file. */
  workWokeAt: number | null
  /** Did the reply a cut turn was sending go out? Until the session is told (rerun.ts `REPLY_WORDS`). Kept in the file. */
  replyNote: 'sent' | 'unsent' | null
  /** The turn Talos cuts for a restart or a setting, kept over its interrupt: the session goes on with it (rerun.ts). */
  cutPlanned: TurnRecord | null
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
  /** The conversation a start that may change the folder left (or that a plan may refuse), until that start's session has had a turn (settleMove). Kept in the file. */
  movedFrom: Conversation | null
  /** The generation each start under way began at: one of an older generation was cancelled, and only winds down. */
  beginGens: number[]
  /** The failure the thread is in can clear by itself: kept in the file, so a restart arms the retry again. */
  retryable: boolean
  exitedTold: boolean
  /** The tools the turn that runs has called so far, and whether it is the one a pointer started (unclaimed.ts). */
  seen: TurnSeen
  pointerTurn: boolean
  /** The uuid of the message that opened the turn, while it still waits in the CLI's queue (null: Claude has taken it, or began the turn by itself): a job's result does not end the turn then (steer.ts `jobResult`). */
  sentUuid: string | null
  /** The hub is being asked for the message that starts the next turn; `more`: another one came meanwhile (first-turn.ts). */
  asking: { more: boolean } | null
  /** The turn that was started with the message itself, until that is settled (its message's uuid). */
  firstTurn: string | null
  /** The plan limit a rejected event named, kept past the turn (the CLI sends it once; later results still need its reset): unclaimed.ts. */
  lastLimit?: UsageLimitHit
  /** The turn the owner stopped (its `turn_started_at`): its result is not judged as a lost message (owner-stop.ts). */
  stoppedTurn?: string
  /** The cut turn a Stop named last: a second tap on it says nothing (owner-stop.ts). */
  stoppedCut?: string
  lastTurnStart: number
  /** The command names the init message listed (the fallback when the live query cannot be asked, slash.ts). */
  initCommands: string[]
  /** The tool asks that wait for the owner (can-use-tool.ts). */
  asks: ToolAsks
  /** Catches the CLI's own answer to the command typed into this session (slash-reply.ts). */
  reply: SlashReply
  /** Pinned to this start. A later status report may change the mode, never whether Bypass is allowed. */
  permission?: {
    lead: boolean
    bypass: boolean
    check(mode: string): Promise<string | null>
    changing?: boolean
    /** The mode it was started in, until Claude reports one with its first turn: only the menu shows it. */
    started?: string
    /** Ask me or Auto, once the owner changed it here. The session runs in Claude Code's `default` under both (no-card.ts). */
    chosen?: 'default' | 'auto'
    /** The mode a plan interrupted (outside-mode.ts). */
    plan?: { before?: string }
    /** The mode before it was loosened outside Talos: a job for another computer is given no more than this. */
    own?: FleetModeT
  }
  reportedMode?: string
  mode: string | undefined
  /** The session was started because the owner is typing, and nothing has gone into it (warm.ts); and when that last happened. */
  warm: Warm | null
  warmedAt: number | null
  lockNote: string | null
  /** The MCP servers this thread's starts leave out for an hour (mcp-stall.ts). */
  mcpSkip: McpSkip | null
  /** A message steered into the running turn and not yet taken, and the uuids sent to this child (steer.ts). */
  steer: SteerState
  /** Ends this child's turns at the reply marked as the last, when that is on (supervisor/main-last-reply.ts). */
  last?: MainLastReply
}

/** The conversation the entry holds, for a start that may have to give it back (session-launch.ts `prepareSession`); null: it has none. */
export function conversationOf(rec: Pick<Rec, 'entry' | 'folderUnknown' | 'agent'>): Conversation | null {
  const { session_id, previous_ids, cwd, launched } = rec.entry
  if (session_id === null) return null
  const was = { session_id, previous_ids, cwd, launched, folderUnknown: rec.folderUnknown }
  return rec.agent === null ? was : { ...was, agent: rec.agent }
}

/**
 * Only a turn in the new folder makes a folder change real: a session that failed or ended without one leaves the entry's conversation as
 * it was, so the old folder set back resumes it, and the next start in the new one leaves it again.
 */
function settleMove(rec: Rec, to: SdkState): void {
  if (to === 'failed' || to === 'parked' || to === 'off') {
    if (rec.movedFrom) {
      const { folderUnknown, agent, ...was } = rec.movedFrom
      rec.entry = { ...rec.entry, ...was }
      rec.agent = agent ?? null
      rec.folderUnknown = folderUnknown // with the conversation it belongs to
    }
  } else if (to !== 'running') return
  rec.movedFrom = null
}

/** What every state move does to the record (runner.ts `go`): the asks and what was noted of the turn, the conversation a folder change left, and the file's word. */
export function enterState(rec: Rec, to: SdkState): void {
  // a turn that ended, a park, a stop or a child that left: nothing noted of it stays, and no ask but a living helper's after a turn
  if (to !== 'running') forgetTurn(rec, to !== 'idle')
  settleMove(rec, to)
  if (to === 'off') rec.lostWork = [] // the owner stopped it: nothing wakes it
  if (to === 'off') forgetCut(rec) // stopped; a new message ends the question (runner.ts `toldCut`)
  if (to === 'running' && rec.pointerTurn) rec.entry = { ...rec.entry, limit_reset: null } // a turn runs again
  settleWarm(rec, to)
  rec.entry = { ...rec.entry, state: FILE_STATE[to] }
}

/** A fresh record: nothing running, no timers, no turn. */
export function makeRec(id: string, entry: WorkerEntryT, state: SdkState, start: string | null, asks: ToolAsks): Rec {
  const rec: Rec = {
    id,
    state,
    entry,
    agent: null,
    textPosted: false,
    rewindResult: undefined,
    folderUnknown: false,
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
    timers: undefined,
    remote: null,
    limitUntil: null,
    holdTimer: null,
    holdSince: null,
    messageAt: null,
    holdWhy: null,
    startAsked: null,
    startCancelled: false,
    switchingUntil: null,
    turn: null,
    rerunNext: false,
    lostWork: [],
    workWokeAt: null,
    replyNote: null,
    cutPlanned: null,
    resumeTimer: null,
    retryTimer: null,
    requestTimer: null,
    requestRetryTimer: null,
    requestRetry: null,
    retryTries: 0,
    beginning: false,
    movedFrom: null,
    beginGens: [],
    retryable: false,
    exitedTold: false,
    seen: { tools: [] },
    pointerTurn: false,
    sentUuid: null,
    asking: null,
    firstTurn: null,
    initCommands: [],
    asks,
    reply: new SlashReply(undefined, () => rec.q),
    mode: undefined,
    warm: null,
    warmedAt: null,
    lockNote: null,
    mcpSkip: null,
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

/** Does the owner want this session reachable from outside (only Claude's own can be)? */
export const staysUp = (rec: Rec): boolean => rec.agent === null && rec.remote?.wanted === true

/** Is such a session started again by itself? Not after the owner's own park, nor after one for the plan's limit until that resets. */
export const comesBack = (rec: Rec, now: number): boolean => {
  const why = rec.entry.stopped_why
  return staysUp(rec) && why !== 'owner' && !(why === 'cap' && now < (rec.limitUntil ?? 0))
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
  thread: (id: string) => WorkerThread | undefined,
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
      // as the running session was started
      project: () => recs.get(id)?.entry.launched?.project !== undefined && thread(id)?.project?.since !== undefined,
      helperRuns: (agentId) => helperRuns(recs.get(id), agentId),
      noCard: {
        main: () => {
          const main = mainModeNow(talosHome)
          // only ever narrower than Main
          return main === 'auto' || main === 'bypassPermissions' ? (recs.get(id)?.permission?.chosen ?? main) : main
        },
        settings: () => askRuleSettings(settingsFileFor(talosHome, id), recs.get(id)?.entry.cwd ?? '/'),
        closed: () => closedFolders(talosHome, thread(id)?.project?.agentFolder === true),
        inbox: process.env.TALOS_INBOX_ROOT || paths(talosHome).inbox,
      },
      mode: () => recs.get(id)?.mode,
      setMode: (m) => {
        const r = recs.get(id)
        if (r) {
          r.mode = m
          delete r.reportedMode // wait for the child to confirm the mode update
          delete r.permission?.started
          delete r.permission?.own
          save(r)
        }
      },
      talosHome,
      askChanged: () => {
        const r = recs.get(id)
        if (r?.turn) save(r)
      },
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
    cwd: AbsolutePath.safeParse(thread.cwd).success ? thread.cwd : '/', // text that is no path would make the saved entry unreadable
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
function stoppedWhyOf(asked: WorkerAsked): WorkerEntryT['stopped_why'] {
  return asked === 'stop' ? null : asked === 'cap' || asked === 'idle' || asked === 'steer_silence' ? asked : 'owner'
}

/** The entry as an asked end begins. Parked by hand, the thread does not go on by itself at the plan's reset (wake-me/limit-reset.ts); a restart does. */
export function askedEntry(entry: WorkerEntryT, asked: WorkerAsked): WorkerEntryT {
  return {
    ...entry,
    stopped_why: stoppedWhyOf(asked),
    ...(asked === 'owner' ? { limit_reset: null, cut_turn: null } : {}),
  }
}

/** The child's group is gone: the entry no longer names a pid. */
export function forgetChild(rec: Rec): void {
  delete rec.permission
  rec.child = null
  rec.reaping = null
  rec.entry = { ...rec.entry, pane_pid: 0 }
}

/** The turn is over: its open asks are withdrawn and what was noted of it is dropped, also when it was cut and no result came (the next session's turn must not be judged by it). `stopped`: a living helper's asks go too. */
export function forgetTurn(rec: Rec, stopped?: boolean): void {
  rec.asks.withdrawTurn(stopped)
  rec.seen = { tools: [] }
  rec.pointerTurn = false
  rec.sentUuid = null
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
  rec.remote?.ended()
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
  // a folder that is not there is the owner's to put back: the message waits for the next start (folder-gone.ts)
  const gone = saysFolderGone(detail, rec.entry.cwd)
  if (!keepOwed && !gone) {
    rec.owed = false
    rec.rerunNext = false
  }
  rec.turn = null
  askInstead(rec)
  rec.holdSince = null // a failed start waits for nothing: the next hold is timed from its own start
  rec.entry = {
    ...rec.entry,
    error: {
      code: code as 'start_failed',
      detail,
      ...(gone ? { folder: rec.entry.cwd } : {}), // now: the entry may get its old folder back
      at: isoOf(clock.now()),
    },
    turn_started_at: null,
  }
}

/** When the wait for the pane engine began, from the end the router was told. */
const paneWaitStart = (until: number): number => until - SDK_HOLD_S * 1000

/**
 * Sets the time a held start is judged from; true when it changed. The wait for the pane engine is timed from its own start. When the pane
 * lets go, the short wait for a slot (or the seal, the login) begins then, not when the message came (#2274). `switchingUntil` stays on
 * through it, so the router keeps the message. Once that end has passed the router's last wait runs, so no new wait is given.
 */
export function stampHold(rec: Rec, now: number, paneHeld: boolean): boolean {
  const was = rec.holdSince
  const until = rec.switchingUntil
  rec.holdSince ??= now
  if (until !== null) {
    if (paneHeld) rec.holdSince = paneWaitStart(until)
    else if (rec.holdSince <= paneWaitStart(until) && now <= until) rec.holdSince = now
  }
  return rec.holdSince !== was
}

export function restoreRec(rec: Rec, s: StoredSdk): void {
  // the bridge went away before a turn in the new folder; settled here, on every path, as its session is never taken up again
  rec.agent = s.agent ?? null
  rec.folderUnknown = s.folderUnknown === true // first: a conversation given back brings its own word on the folder
  rec.movedFrom = s.movedFrom ?? null
  rec.mcpSkip = s.mcpSkip ?? null
  settleMove(rec, 'parked')
  rec.rewindResult = s.rewindResult
  rec.workWokeAt = s.workWokeAt ?? null
  rec.limitUntil = s.limitUntil ?? null
  rec.replyNote = s.replyNote ?? null
  rec.switchingUntil = s.switchingUntil ?? null
  rec.owed = s.owed // on every path (an old group that will not end too): a later save must not drop the message
  rec.startCancelled = s.owed && s.startCancelled === true
  rec.rerunNext = s.owed && s.rerunNext === true
  rec.rerunOf = rec.rerunNext ? s.rerunOf : undefined
  rec.retryable = rec.state === 'failed' && s.retryable === true
  rec.holdSince = s.owed ? (s.holdSince ?? null) : null // nothing owed, nothing waiting: an old stamp is dropped
  rec.messageAt = s.owed ? (s.messageAt ?? null) : null
  // the pane wait ends with the stamp; a later time is the slot wait's own, begun when the pane let go (stampHold)
  if (s.owed && rec.switchingUntil !== null)
    rec.holdSince = Math.max(paneWaitStart(rec.switchingUntil), rec.holdSince ?? 0)
  rec.turn = stateFromFile(s.entry.state) === 'running' ? (s.turn ?? null) : null // by the file: a stuck group forces `failed`
}

/** A status with another mode than the chat ran in, and no change of Talos's own under way: somebody changed it in the Claude app. */
function noteOutsideMode(rec: Rec, mode: string): string | undefined {
  const launch = rec.permission
  if (!launch) return
  launch.plan ??= {}
  const from = changedFrom(launch.plan, rec.mode, mode)
  if (from === undefined || launch.changing) return
  const [was, now] = [parseFleetMode(from), parseFleetMode(mode)]
  if (was && now && isNarrower(was, now)) launch.own ??= was
  if (mode === 'default') launch.chosen = 'default' // asked for, so it holds in a project on Auto too
  if (mode === 'bypassPermissions') delete launch.chosen
  return outsideModeLine(mode, false)
}

/** Only the current query's stream reaches here. An init without a recognised mode clears the previous report. */
export function recordReportedMode(rec: Rec, m: SdkMessage, tell: (line: string) => void): boolean {
  if (m.type !== 'system' || (m.subtype !== 'init' && m.subtype !== 'status')) return false
  if (m.subtype === 'status' && !('permissionMode' in m)) return false
  const mode = 'permissionMode' in m && typeof m.permissionMode === 'string' ? m.permissionMode : undefined
  const line = mode && m.subtype === 'status' ? noteOutsideMode(rec, mode) : undefined
  if (line) tell(line)
  if (mode) rec.mode = mode
  const started = rec.permission?.started !== undefined
  delete rec.permission?.started
  if (rec.reportedMode === mode) return started
  if (mode) rec.reportedMode = mode
  else delete rec.reportedMode
  return true
}
