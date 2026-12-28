// The types the thread-session lifecycle (apps/bridge/src/worker-lifecycle/) takes from its host: a worker's pane, a dedicated
// thread, one start's plan, and the small shapes they use. Types only (nothing here is read or written on the wire), here and
// not in the bridge so the fake port in packages/testkit can build on them: testkit never imports the bridge.

import type { JwkP256T } from './models.ts'
import type { ProjectSettings } from './projects.ts'
import type { DialogKeyKind, PtyDialogKey, PtyExit, PtyLaunch, PtySendResult } from './supervisor.ts'
import type { PointerHoldReasonT, WorkerEntryT, WorkerFailureT } from './thread-sessions.ts'

export type { JwkP256T, PointerHoldReasonT, WorkerEntryT }

/** One system row's fate: sent, failed, or not known in time. */
export type WorkerPostOutcome = 'sent' | 'failed' | 'unknown'

/**
 * Where the owner answers a worker's pane: its attach command, the restart command and the machine's name; `windows` on the
 * Windows PC, whose owner has no terminal.
 */
export type WorkerWhere = { attach: string; restart: string; machine: string; windows?: boolean }

/** One row of the process table (what the background-work look reads). */
export type WorkerProc = { pid: number; ppid: number; name: string; argv?: string[] | null }

/** Which side of a thread's launch the privilege ceiling refused (the values of WorkerCeilingAxis). */
export type WorkerCeilingAxisName = 'permission_mode' | 'mcp' | 'deny_rules'

/** The pane as the owed pointer needs it (the tmux host has all of it). */
export interface WorkerPointerPane {
  clientActivities(): Promise<number[] | null>
  /** Copy mode (the owner scrolled back): keys would be mode commands and an Enter would only leave the mode. */
  inCopyMode(): Promise<boolean | null>
  visibleRowsEscaped(): Promise<string[] | null>
  sendText(text: string): Promise<PtySendResult>
  sendEnterKey(): Promise<PtySendResult>
  sendBackspaces(n: number): Promise<PtySendResult>
}

/** What the lifecycle needs of one worker's pane (the tmux host has all of it). */
export interface WorkerHost extends WorkerPointerPane {
  /** The pane's visible rows without colours (null when the capture failed). */
  visibleRows(): Promise<string[] | null>
  /** One key of a dialog answer, by tmux key name. */
  sendDialogKey(key: PtyDialogKey, kind?: DialogKeyKind): Promise<PtySendResult>
  /** Why the host's key guard refused the last key, for the audit. */
  lastKeyRefusal?(): { why: string; row?: string } | null
  /** Status-row parts not yet known, allowed or refused, by shape, each once per supervisor run. */
  unknownShapes?(): Array<{ event: string; shape: string }>
  start(launch: PtyLaunch): Promise<number>
  probe(): Promise<{ kind: 'running'; pid: number } | { kind: 'dead' } | { kind: 'gone' } | { kind: 'unknown' }>
  attachIfRunning(session: string): Promise<number | null>
  signal(sig: NodeJS.Signals): boolean
  close(): Promise<void>
  detach(): void
  onExit(cb: (exit: PtyExit) => void): void
  /** The pid this host started or adopted after checking it (null when none): the only pids that count as ours. */
  childPid(): number | null
  /** When the pane last drew anything (wall ms), or null when tmux did not say: output makes a worker busy. */
  lastOutputAt(): Promise<number | null>
}

/** A session option that is there but cannot be read. */
export type WorkerUnreadOpt = 'session_opts' | 'cwd' | 'model' | 'effort' | 'compact_window'

/** A dedicated thread as config.json has it. */
export type WorkerThread = {
  id: string
  cwd: string
  model: string
  effort: string | null
  parentCwd: string | null
  /** What runs the thread: `cli` (a pane; absent too) or `sdk` (the SDK runner, apps/bridge/src/sdk-thread/): the pane engine skips an sdk thread. */
  runtime?: 'cli' | 'sdk'
  /** The agent saved with the thread, when it is not Claude (thread-agent.ts). */
  agent?: string
  /** The thread's name in config.json, for its notices (its id when it has none). */
  name?: string | null
  /** Minutes of no activity before the session is parked. */
  idleParkMin?: number
  /** session_opts.compact_window: tokens to compact at; absent = the same as the owner's other sessions. */
  compactWindow?: number
  memory?: boolean
  /** A project and what it may open (projects.ts); absent: an agent's thread. */
  project?: ProjectSettings
  /** session_opts.mcp_allow: absent = no list; a list, even empty = strict. */
  mcpAllow?: string[]
  /** session_opts.fleet_lead is on: the thread's session is pre-allowed `fleet_send` (nothing else is). Absent: not the fleet lead. */
  fleetLead?: true
  /** The plugins switched on at the owner's user scope now (`<name>@<marketplace>`): a change restarts the session after its turn. */
  plugins?: string[]
  /** The thread's own `plugins` list in config.json (`<name>@<marketplace>`), as written: switched on for this thread's launch only, when installed. Absent: none. */
  threadPlugins?: string[]
  /** Session options that are there but cannot be read: each such field is its default, never a reason to restart. */
  optsUnread?: WorkerUnreadOpt[]
  /** A sub-thread (a parent_id): what its start needs beyond its effective options. */
  sub?: {
    parentId: string
    ownCwd: boolean
    shares?: boolean
    refusal: string | null
    unreadable: Record<string, string>
  }
  /** config.json gives this thread a pane, but another agent than Claude answers in it: the SDK runner keeps it and starts nothing. */
  inPane?: true
}

/** The launch of one start, or why it may not start. */
export type WorkerPlan =
  | {
      launch: PtyLaunch
      settingsJSON: string
      cwd: string
      /** Servers on the thread's MCP list it starts without: not found anywhere, or never allowed. Told once per launch. */
      mcpLeftOut?: { missing: string[]; refused: string[] }
      /** config.json could not be read and the extra lock was kept on: one plain line for the owner. */
      lockNote?: string
      /** The folder's own settings files, which the session does not load: told once per launch. */
      settingsIgnored?: string
      /** The thread is a project: the folders closed to it (none: it may open the agent's folder). */
      project?: { closed: string[] }
      /** The thread's own WORKER.md, for a session outside the agent folder: its helpers are given it too. */
      rules?: string
      /** This launch's spec hash, kept for restart-on-update. */
      specHash?: string
      /** The digest of the instructions handed to a session outside the agent folder. */
      instructionsHash?: string
      /** A dry plan's only: this spec's hash with a recorded instructions digest in place of its own. */
      specWith?: (instructionsHash: string) => string | undefined
    }
  | {
      refused: {
        code: WorkerFailureT
        detail: string
        axis?: WorkerCeilingAxisName
        /** Main's own --settings (its path, or that it was inline) could not be read. */
        mainSettingsUnreadable?: string
        /** Main runs in a mode a thread session cannot be held to (its name). */
        mainRestricted?: string
        /** The session's permission hook cannot run (why). */
        hookMissing?: string
        /** With `hookMissing`: there is no sealed kit release at all yet (no `current`), so one may appear by itself. Never set for a seal problem or a release missing a file. */
        hookAbsent?: true
      }
    }

/** What one start asks its plan: the thread, the session id, how it runs, and the login environment it builds on. */
export type WorkerPlanRequest = {
  thread: WorkerThread
  sessionId: string
  resume: boolean
  /** This resume runs the turn that was cut off again; given only when true. */
  resumeTurn?: boolean
  nonce: string
  baseEnv: Record<string, string>
  /** The update check's plan: the same launch and spec hash, nothing written. */
  dry?: boolean
  /**
   * The plan is for an SDK session: with no MCP list its launch names the worker's own talos-app-only file even in the agent folder, which
   * the SDK child then reads strictly (a headless child starts every project server nobody answered for, where a pane asks first).
   */
  sdk?: true
  /**
   * Set only by the Mac host's gate (macGate.plan), on an SDK plan, after the seal holds and the app's sandbox profile for the folder is in
   * force: the one plan that may take a case-folding disk (a Mac's own). A CLI plan never has it.
   */
  macHost?: true
  /**
   * An SDK start that leaves every MCP server but talos-app out of its file (a resume whose servers never finished connecting, #1662). The
   * plan keeps every deny rule, the connector switch and the plugin switches the full plan has: it only drops servers.
   */
  mcpOnlyTalos?: true
  /** Servers still waiting at the end of a resumed start. */
  mcpOmit?: readonly string[]
}

/** Why a start is going to be refused whatever happens (so a doomed start never parks another session to make room). */
export type WorkerStartRefusal = {
  code: WorkerFailureT
  detail: string
  mainSettingsUnreadable?: string
  mainRestricted?: string
  hookMissing?: string
  hookAbsent?: true
  /** Nobody knows whether Claude answers in this thread: the line that says so. */
  notClaude?: string
}

/**
 * Everything the thread-session lifecycle needs from the machine it runs on, in five groups. A platform supplies each; the
 * lifecycle above them is shared (one module, worker-lifecycle/). The fake port in
 * packages/testkit builds one from a fake clock. Its members are called detached from the group (plain functions, not methods that use `this`).
 */
export interface WorkerPort {
  /** The panes: one host per thread session, and the process table the background-work look reads. */
  panes: {
    hostFor(threadId: string): WorkerHost
    processes?: {
      table?(): WorkerProc[] | null
      argv?(pid: number): string[] | null
      /** Milliseconds since boot; null where there is none. */
      bootMs?(): number | null
      /** Ends what a launch left running, found by its nonce. */
      reap?(nonce: string, notBeforeBootMs?: number): Promise<{ found: number; killed: number[] } | undefined>
      /** Does this pid lead its own process group, with a process in it holding this launch's nonce? (a pane that is this thread's own). */
      launchedHere?(pid: number, nonce: string): boolean
    }
  }
  /** What config.json, the supervisor and Main say now: read each pass, a null meaning "could not be read, keep the last". */
  config: {
    /** The dedicated threads; null when config.json cannot be read. */
    threads(): WorkerThread[] | null
    maxLive?(): number | null
    agentDir?(): string | null
    /** Why Main now runs in a mode no thread session can be held to, or null. */
    mainNarrowed?(): string | null
    mainSignedIn?(): boolean
    mainPanePid(): number
    supervisorPid: number
    /** The owner's switch for thread sessions (supervisor.json `workers`): false, and workers.json says none are supported here. */
    workersOn?: () => boolean
    restartOnUpdate?(): boolean | null
    updateGovernor?(): string | null
    defaultThread?(): string | null
    releaseId?(): string | null
    autoContinue?: (() => boolean) | undefined
    preflight?(threadId: string, baseEnv: Record<string, string>): WorkerStartRefusal | null
    parentFolderProblem?(parentCwd: string): string | null
    realFolder?(cwd: string): string | null
  }
  /** What a start needs from the plan side: its launch, the login environment, whether a session was saved, a new id. */
  launch: {
    plan(o: WorkerPlanRequest): WorkerPlan
    loginEnv: { current(): Record<string, string> | null; refreshIfDue(): void }
    /** Has Claude Code saved this session's transcript? In the worker's own config folder. */
    sessionSaved(cwd: string, sessionId: string, env: Record<string, string>): boolean
    newSessionId(): string
    /** Where Claude Code kept this session's transcript (the worker's own config folder), or null when it cannot be found. */
    transcriptPath?(cwd: string, sessionId: string, env: Record<string, string>): string | null
    /**
     * The conversation the pane with this pid really runs now (it moves on the owner's /clear or /resume, and the launch's own
     * id is then stale), or null when it cannot be told. Asked before a park so the next start resumes the right one.
     */
    liveSessionId?(pid: number, env: Record<string, string>): Promise<string | null>
  }
  /** The platform's own facts and the hooks the owner's answers come through. */
  platform: {
    /** The Talos home the shared files (workers.json, wake, control, ready, nonce) live under. */
    home: string
    /** Monotonic seconds. */
    monoS(): number
    /** False while this process cannot show it holds the right to run (the supervisor's lock): no passes until true again. */
    mayRun?(): boolean
    where?(threadId: string): WorkerWhere
    signInCard?: (() => 'posted' | 'coming' | 'none') | undefined
    /** A paired, not revoked device's key (a tap's proof); none: no answer ever proves itself. */
    pinnedKey?(deviceId: string): JwkP256T | undefined
    /** The pauses between the looks of a dialog answer (tests make them instant). */
    sleep?(ms: number): Promise<void>
  }
  /** One system row into a thread; none: the notices are recorded and not sent. */
  post?(thread: string, text: string, quiet?: boolean): Promise<WorkerPostOutcome>
  /**
   * The SDK runner beside this lifecycle (the TypeScript supervisor only; apps/bridge/src/sdk-thread/): a thread is owned by one side at
   * a time, and a switch waits for the side that has it. `owns`: the runner still holds this thread (a session, or its hand-over not done),
   * so no pane starts for it. `live`: SDK sessions that hold a slot under max_live, counted with the panes.
   */
  sdk?: { owns(threadId: string): boolean; live(): number }
  audit(event: string, fields?: Record<string, string>): void
}
