// The types of the thread-session manager (workers.ts): what it needs of a worker's tmux host, a dedicated thread, a start's
// plan, what the supervisor hands it, and its runtime per thread. Here so the manager's file is its behaviour alone.

import type {
  JwkP256T,
  PointerHoldReasonT,
  WorkerEntryT,
  WorkerFailureT,
  WorkerHost,
  WorkerPlan,
  WorkersFileT,
  WorkerThread,
  WorkerUnreadOpt,
} from '@talos-app/protocol'
import type { Proc } from '../supervisor/bg-work.ts'
import type { LoginEnvCache } from '../supervisor/login-env.ts'
import type { SignInCardState } from '../supervisor/signin-desk.ts'
import type { CutTurn } from './cut-turn.ts'
import type { WorkerAsked, WorkerEvent } from './interface.ts'
import type { OwedState } from './owed-pointer.ts'
import type { TurnWait } from './worker-cap.ts'
import type { OfferState } from './worker-dialogs.ts'
import type { BusyWatch, IdleClock } from './worker-idle.ts'
import type { LaunchDebounce } from './worker-launch.ts'
import type { NoticeRuntime, PostOutcome, Where } from './worker-notices.ts'

/** The pane, thread and plan types live in the protocol package (worker-port.ts); re-exported here until the module owns them. */
export type { WorkerHost, WorkerPlan, WorkerThread } from '@talos-app/protocol'
export type UnreadOpt = WorkerUnreadOpt

export type WorkerDeps = {
  home: string
  /** Main is running and signed in: a thread failed at the sign-in screen starts again on its next message (stateAfterSignin). */
  mainSignedIn?(): boolean
  /** Whether the sign-in card is posted, on its way or not coming (signin-desk.ts), for the thread line. */
  signInCard?: (() => SignInCardState) | undefined
  /** The owner's "continue at the usage limit" switch now (config.json auto_continue_at_limit), for the usage-limit line. */
  autoContinue?: (() => boolean) | undefined
  hostFor(threadId: string): WorkerHost
  /** The dedicated threads; null when config.json cannot be read (the last good list is kept). */
  threads(): WorkerThread[] | null
  /** The threads whose runtime is `sdk` (the SDK runner's): never started here; a pane left running for one is adopted and ended (switch.ts). */
  sdkThreadIds?(): ReadonlySet<string>
  /** The SDK runner still holds this thread (switch.ts): no pane starts for it. */
  sdkOwns?(threadId: string): boolean
  /** SDK sessions that hold a slot under max_live: counted with the panes. */
  sdkLive?(): number
  /** dedicated.max_live; null when config.json cannot be read (the last good one is kept). None: DEFAULT_MAX_LIVE. */
  maxLive?(): number | null
  plan(o: {
    thread: WorkerThread
    sessionId: string
    resume: boolean
    /** This resume runs the turn that was cut off again (cut-turn.ts); given only when true. */
    resumeTurn?: boolean
    nonce: string
    baseEnv: Record<string, string>
    /** The update check's plan: the same launch and spec hash, nothing written (workers-wiring.ts). */
    dry?: boolean
  }): WorkerPlan
  loginEnv: Pick<LoginEnvCache, 'current' | 'refreshIfDue'>
  /** Has Claude Code saved this session's transcript (it had a turn)? In the worker's own config folder. */
  sessionSaved(cwd: string, sessionId: string, env: Record<string, string>): boolean
  newSessionId(): string
  /**
   * Asked before a start takes a slot: a reason it is going to be refused whatever happens (Main's own --settings cannot be
   * read), so a doomed start never parks another session to make room. None: every start goes on to the plan.
   */
  preflight?(
    threadId: string,
    baseEnv: Record<string, string>,
  ): {
    code: WorkerFailureT
    detail: string
    mainSettingsUnreadable?: string
    mainRestricted?: string
    hookMissing?: string
    notClaude?: string
  } | null
  /**
   * Why a running sub-thread's parent folder no longer holds it beyond the fence itself: a parent folder no session may use (the
   * home folder itself, ~/.claude, the Talos home), as a start would refuse. None: only the fence is asked.
   */
  parentFolderProblem?(parentCwd: string): string | null
  /**
   * Why Main now runs in a mode no thread session can be held to (restricted, safe, bare, personal config locked, or an
   * environment that cannot be known), or null: asked each tick, so a session already running is parked after its turn.
   */
  mainNarrowed?(): string | null
  /** The agent folder (Main's own), where several sessions may work at once (OPTION-C 7.2); none: no folder is exempt. */
  agentDir?(): string | null
  /** A thread folder resolved as the planner resolves it, or null when it cannot be (none: realpath; tests pass their own). */
  realFolder?(cwd: string): string | null
  /** Monotonic seconds. */
  now(): number
  wallMs(): number
  audit(event: string, fields?: Record<string, string>): void
  mainPanePid(): number
  supervisorPid: number
  /** config.json dedicated.restart_on_update (on by default); null when config.json cannot be read (update-restart.ts). */
  restartOnUpdate?(): boolean | null
  /** The usage governor from a live bridge's fresh status.json; null when there is none, it is stale, or it does not say. */
  updateGovernor?(): string | null
  /** The owner's default thread (config.json default_thread, else the phone's fallback), for update-restart.ts's one line. */
  defaultThread?(): string | null
  /** The release this supervisor runs (its own commit, and the kit's), whose change starts update-restart.ts's check. */
  releaseId?(): string | null
  /** One system row into a thread (system-post.ts); none: the notices are recorded and not sent. */
  post?(thread: string, text: string, quiet?: boolean): Promise<PostOutcome>
  /** Where the owner answers a worker's pane: its tmux attach command and this computer's name. */
  where?(threadId: string): Where
  /** A paired, not revoked device's key from devices.json (a tap's proof); none: no answer ever proves itself. */
  pinnedKey?(deviceId: string): JwkP256T | undefined
  /** The pauses between the looks of a dialog answer (tests make them instant). */
  sleep?(ms: number): Promise<void>
  /** The process table for the background-work look, and one process's argv (bg-work.ts reads /proc when none is given). */
  procTable?(): Proc[] | null
  procArgv?(pid: number): string[] | null
  /** Milliseconds since boot (proc-reap.ts bootMsNow when none is given); null where there is none. A test gives a clock of its own. */
  bootMs?(): number | null
  /** Something that happened to a session (lifecycle.ts's events). */
  onEvent?(e: Exclude<WorkerEvent, { kind: 'dropped' }>): void
  /** Where Claude Code kept a session's transcript, or null (WorkerPort launch.transcriptPath). */
  transcriptPath?(cwd: string, sessionId: string, env: Record<string, string>): string | null
  /** The conversation the pane with this pid runs now, or null (WorkerPort launch.liveSessionId): kept before a park. */
  liveSessionId?(pid: number, env: Record<string, string>): Promise<string | null>
  /** What was just published to workers.json, and the process groups that are ours (lifecycle.ts's observe). */
  onPublish?(file: WorkersFileT, ownedPgids: number[]): void
  /** Ends what a launch left running, found by its nonce (proc-reap.ts reapLaunch when none is given). Tests give a recorder. */
  reap?(nonce: string, notBeforeBootMs?: number): Promise<{ found: number; killed: number[] } | undefined>
  /** Does this pid lead its own process group, and does a process in that group hold this launch nonce (worker-repair.ts)? None: no pane is ever taken. */
  paneProof?(pid: number, nonce: string): boolean
}

/** One thread session as the manager keeps it (worker-slots.ts reads and moves it too). */
export type WorkerRuntime = {
  id: string
  entry: WorkerEntryT
  host: WorkerHost | null
  /** Monotonic time of the start (the ready timer), of the park (its grace), of the owner's stop. */
  startedAt: number | null
  parkAt: number | null
  /** A park waiting for the pane's live conversation id (workers.ts): when it began, whose pane, and whether the signal went. */
  liveRead?: { since: number; pid: number; sent: boolean } | null
  /** A switch keeps the pane live until the last check, including while asking for its conversation id. */
  sdkWait?: { since: number; read?: { live?: string | null } }
  killed: boolean
  /** What to do once parked: a restart (fresh: a new session id) goes through park. */
  afterPark: { fresh: boolean } | null
  /** Wall ms of the owner's last stop: a resume or restart written before it is not carried out (worker-slots ownerStopped). */
  stoppedAtMs: number | null
  /** Where the next state goes when the session ends: parked (a park) or off (a stop). */
  endAs: 'parked' | 'off' | null
  /** What asked for the end that is under way (the exit event says it); null when nobody did. */
  asked?: WorkerAsked | null
  baseEnv: Record<string, string> | null
  /** The owed pointer: typed once the session is live, kept across a restart of the supervisor in workers.json. */
  owed: OwedState
  /** Why the pointer waits, as last told (the notice says it once per change). */
  heldFor?: 'draft' | 'no_box' | 'copy_mode' | 'refused' | 'unseen' | 'enter_uncertain' | null
  /** The `pointer_hold` workers.json carries while the pointer is owed and the session has a pane (worker-status.ts): reason, and the wall-clock ISO time this hold began. */
  hold?: { reason: PointerHoldReasonT; since: string } | null
  /** What the pane told the owner (worker-notices.ts). */
  notes: NoticeRuntime
  /** The dialog offered for a card, and the answers taken for it (worker-dialogs.ts). */
  offer: OfferState
  /** The idle clock (worker-idle.ts): the last real activity and the screen body last seen. */
  idle: IdleClock
  /** What busy last read of the pane's output time. */
  busyWatch: BusyWatch
  /** The idle park is held by background work (bg-work.ts): said once per hold. */
  bgHeld?: boolean
  /** The running turn (turn_started_at) has been seen busy: only then does quiet end it (worker-status.ts turnLook). */
  turnSeenBusy?: boolean
  /** When (wall ms) the Enter that began the running turn went in: output in that same second is the line's own echo. */
  turnTypedAtMs?: number
  /** The nonce this start was launched with (the one the session's children inherit): what proc-reap.ts finds them by. */
  nonce?: string
  /** The turn that was cut off in this conversation, for the next start to run again (cut-turn.ts). */
  cut?: CutTurn | null
  /** The footer last said plan mode (or the launch put it there): a turn cut now is not run again. */
  planSeen?: boolean
  /**
   * This launch runs a cut turn again and no new turn has begun since: 'running' until the pane is seen busy, 'ran' until it is
   * quiet again. A session that dies in this state records no cut (at most one automatic re-run in a row).
   */
  resumedTurn?: 'running' | 'ran'
  /** Monotonic s since which the pane has been quiet while resumedTurn is 'running' (it ends the guard after the busy window). */
  resumedQuietSince?: number
  /** The pane's "Interrupted" lines at the last look, whether one appeared since this turn began, and whether it was busy then. */
  interruptsSeen?: number
  turnInterrupted?: boolean
  /** Claude's "esc to interrupt" spinner was on the pane at the last look. */
  hintShown?: boolean
  wasBusy?: boolean
  /** Boot ms (never the wall clock) of the last quiet look, and of where the running turn began (the last quiet look before it went busy). */
  quietAtBoot?: number
  /** Monotonic s since which the pane has been quiet (a quiet that lasts, with nothing waiting on the owner, ends the turn). */
  quietSince?: number
  turnFromBoot?: number
  /** The rows of this tick's look at the pane (null when it could not be read). */
  rows: string[] | null
  /**
   * A start waiting for a slot (worker-cap.ts): since when (monotonic s), how, the worker parked to make room for it, and whether it
   * is held only to type an owed pointer (dropped with the pointer) or for a start someone asked for (the owner, a restart).
   */
  held: { since: number; fresh: boolean; victim: string | null; forPointer: boolean; sdk?: true } | null
  /** A park waiting for the current turn to end (`stopping` until the pane is quiet): why, and the owner's stop limit. */
  turnWait: TurnWait | null
  /** A change to what the running session was started with, waiting out its settle time (worker-launch.ts). */
  launchChange: LaunchDebounce
}
