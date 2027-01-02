// What the SDK thread runner needs from the machine it runs on, as plain functions (a test fills each with a fake; the bridge's
// wiring, step S2, fills them with the real ones). The runner never reads config, files or the clock any other way.
import type { Options, SDKControlGetUsageResponse, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SdkHostPort, WorkerEntryT, WorkerThread } from '@talos-app/protocol'
import type { CompanyRuleCheck } from '../company-rules.ts'
import type { SaidAgent } from '../other-agents/whose.ts'
import type { Handoff } from '../worker-lifecycle/index.ts'
import type { ToolAskSink } from './can-use-tool.ts'
import type { OwnTimer } from './cron-hook.ts'
import type { FirstTurnPort } from './first-turn.ts'
import type { GroupBounds, GroupDeps } from './group.ts'
import type { McpSkip } from './mcp-stall.ts'
import type { NextMessage } from './next-message.ts'
import type { SdkOptionDeps } from './options.ts'
import type { Conversation } from './rec.ts'
import type { TurnRecord } from './rerun.ts'
import type { SdkCommandInfo, SdkMcpInfo } from './slash.ts'
import type { SpawnDeps } from './spawn.ts'

/** The messages of a query the runner reads: its type, the init message's session id, a turn's result, the tool names a turn called or was refused. Nothing else is looked at. */
export type SdkMessage = {
  type: string
  subtype?: string
  parent_tool_use_id?: string | null
  session_id?: string
  /** The init message's command names (slash.ts), its skills, and a `commands_changed` push's whole list (command-share.ts). */
  slash_commands?: unknown
  skills?: unknown
  commands?: unknown
  /** An assistant message's content (its tool calls are read, unclaimed.ts) and a result's refused tools (names only). */
  message?: unknown
  /** A streamed event's body (a tool call that has begun to stream is seen in it, rerun.ts). */
  event?: unknown
  permission_denials?: unknown
  /** A `rate_limit_event`'s body (usage/sdk-usage-recorder.ts reads it). */
  rate_limit_info?: unknown
  /** A result's usage counts, cost, duration and id (usage/turn-usage.ts reads them). */
  usage?: unknown
  total_cost_usd?: unknown
  duration_ms?: unknown
  uuid?: unknown
  /** A `system` status frame's word, a task frame's spawn depth and an `api_retry`'s body (request-watch.ts reads them). */
  status?: unknown
  spawn_depth?: unknown
  attempt?: unknown
  error_status?: unknown
}

/** The part of the SDK's `Query` the runner uses (the real one has more: it fits). */
export interface SdkQuery {
  [Symbol.asyncIterator](): AsyncIterator<SdkMessage>
  setPermissionMode?(mode: NonNullable<Options['permissionMode']>): Promise<void>
  interrupt(): Promise<unknown>
  /** The SDK's own stop of ONE background task or subagent by id (the real query has it; a fake or an old SDK may not). It answers when the stop is asked for: the task's `task_notification` (status stopped) follows. */
  stopTask?(taskId: string): Promise<void>
  /**
   * The SDK's move of a running foreground command or subagent to the background (the real query has it; a fake or an old SDK may not).
   * With a tool call id it moves that one; with none it moves every one (the owner's Ctrl+B), so the runner always passes an id. True:
   * at least one task moved. False: the id matched no foreground task, which includes one the CLI has not registered yet. It throws when
   * background tasks are turned off.
   */
  backgroundTasks?(toolUseId?: string): Promise<boolean>
  close(): void
  initializationResult(): Promise<unknown>
  /** The SDK's `get_usage` probe (the plan's limit windows); the usage recorder asks it once at a session's start. */
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(opts?: {
    skipBehaviors?: boolean
  }): Promise<SDKControlGetUsageResponse>
  /** The commands the session has (the real query has it; a fake may not). */
  supportedCommands?(): Promise<SdkCommandInfo[]>
  /** The models the installed Claude Code offers, with their effort levels (the real query has it; a fake may not). */
  supportedModels?(): Promise<unknown[]>
  /** The SDK's live model and flag-settings changes (the real query has them; a fake may not): `/model x` and `/effort x` on Main use them. */
  setModel?(model?: string): Promise<void>
  applyFlagSettings?(settings: Record<string, unknown>): Promise<void>
  /** The SDK's MCP calls (the real query has them; a fake may not): `/mcp` lists and flips servers through them. */
  mcpServerStatus?(): Promise<SdkMcpInfo[]>
  toggleMcpServer?(serverName: string, enabled: boolean): Promise<void>
  reconnectMcpServer?(serverName: string): Promise<void>
  /** In the SDK's code but not in its types (0.3.299): Remote Control for the process that runs (remote-control.ts). */
  enableRemoteControl?(enabled: boolean, name?: string): Promise<unknown>
  /** In the SDK's code but not in its types (0.3.299): signs out of one server. */
  mcpClearAuth?(serverName: string): Promise<unknown>
  /** The SDK's sign-in calls (at run time only: its type files do not list them), used for Main's `/mcp signin` (mcp-signin.ts). */
  mcpAuthenticate?(serverName: string): Promise<unknown>
  mcpSubmitOAuthCallbackUrl?(serverName: string, callbackUrl: string): Promise<unknown>
  /** The SDK's live replace of the dynamic MCP servers (the real query has it; a fake may not): Main's added tools are set through it (supervisor/main-added-mcp.ts). */
  setMcpServers?(
    servers: NonNullable<Options['mcpServers']>,
  ): Promise<{ added?: string[]; removed?: string[]; errors?: Record<string, string> }>
  /** The SDK's own `/context` numbers (the real query has it; a fake may not): `/context` is answered from it, and so is the meter's window. */
  getContextUsage?(opts?: { detail?: 'summary' | 'full' }): Promise<SdkContextUsage>
}

/** What the meter and `/context` read of `getContextUsage()`: the tokens in the window and the window the session really has (the real answer has more). */
export type SdkContextUsage = {
  model?: string
  totalTokens: number
  maxTokens: number
  /** The breakdown rows, when the answer has them (context-table.ts reads them, every field checked). */
  categories?: { name: string; tokens: number; kind?: string; isDeferred?: boolean }[]
  memoryFiles?: { path: string; tokens: number }[]
}

/** The SDK's `query`, as the runner calls it: always with a streaming input. Injectable. */
export type SdkQueryFn = (p: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => SdkQuery

/** What the runner keeps of one thread in workers.json: the entry (with `runtime: 'sdk'`) and the supervisor-side fields. */
export type RewindResult = { id: string; ok: boolean; text: string }

export type StoredSdk = {
  rewindResult?: RewindResult
  entry: WorkerEntryT
  /** The agent whose process and conversation the entry names, when it is not Claude (the hub reads it: hub/server.ts). */
  agent?: string
  reportedMode?: string
  /** The mode before it was loosened outside Talos (rec.ts). */
  ownMode?: string
  /** A message waits for a pointer (kept across a park, a stop and a restart: the next start delivers it once). */
  owed: boolean
  /** The start time (proc-identity.ts) of the process `entry.pane_pid` names: with the pid it names one process, so a recycled pid is never signalled. */
  start: string | null
  /** The process is a warmed one: the entry reads as before it (warm.ts), and the process proof takes it (live-worker.ts). */
  warm?: true
  mcpSkip?: McpSkip
  /** The end (ms) of the hold on a thread that left `sdk` while this runner still ends its turn: the router keeps its messages from Main until then. Absent or null: none. */
  switchingUntil?: number | null
  holdSince?: number
  /** A park cancelled the start of the message still owed: a restore does not start for it. */
  startCancelled?: true
  /** When the newest message that waits for a held start came (ms). Absent: no start is held, or an older bridge wrote the file. */
  messageAt?: number
  rerunNext?: boolean
  rerunOf?: string
  /** The names of the background work the child runs, or ran when the last bridge ended and the thread was not told yet (lost-work.ts). The Mac's updater reads it. */
  background?: string[]
  /** Start of the newest live background task (wall-clock ms). */
  backgroundStartedAt?: number
  /** The one-shot timers the child runs (cron-hook.ts). */
  timers?: OwnTimer[]
  /** The park for the plan's limit: when that limit resets (ms). */
  limitUntil?: number
  /** When the thread was last woken for lost work (ms): at most once an hour. */
  workWokeAt?: number
  /** What the session has to hear of the reply its cut turn was sending (rerun.ts). */
  replyNote?: 'sent' | 'unsent'
  /** A failed start whose cause can clear by itself: a restart tries it again (start-retry.ts). */
  retryable?: true
  /** The Talos version whose start failed: a newer one tries it again once, since the update may have mended the cause. Absent: an older one. */
  failedIn?: string
  /** The conversation came from the pane engine without the folder it ran in, and has not been started since. */
  folderUnknown?: true
  /** The pointer turn that was running: whether it had called a tool (a cut one is run again once only if not), and whether it was a re-run. Absent: none. */
  turn?: TurnRecord | null
  /** The conversation a start in another folder left, while its session has had no turn there: a restart goes back to it (rec.ts `settleMove`). */
  movedFrom?: Conversation
}

export interface SdkStore {
  /** The entries of runtime `sdk`, as the file has them now. */
  load(): Record<string, StoredSdk>
  /** One thread's entry, from one read of the file: `absent` when it has none, `unreadable` when the file or the entry cannot be read. */
  read?(threadId: string): StoredSdk | 'absent' | 'unreadable'
  /** Writes one thread's entry. False when the file cannot take it (torn, or this thread's own entry unreadable): the runner audits it and goes on. */
  save(threadId: string, s: StoredSdk): boolean
  /** Takes one thread's entry out (its session was handed to the pane engine). False when the file cannot be written. */
  delete(threadId: string): boolean
  /** What the file could not give back: it is torn (every thread's owner is unknown) or these threads' entries do not parse. None: all is readable. */
  unreadable?(): { torn: boolean; ids: string[] }
}

export type Clock = {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
}

/** What the runner needs from its machine, on top of the host contract. `sealOk()` false: the runner starts nothing (fail closed). */
export interface SdkThreadPort extends SdkHostPort {
  clock: Clock
  queryFn: SdkQueryFn
  /** The dedicated threads; null when config.json cannot be read. */
  threads(): WorkerThread[] | null
  /**
   * The thread's runtime: `cli` (a pane, the default) or `sdk`. The runner starts nothing for a thread that is not `sdk`.
   */
  runtime(threadId: string): 'cli' | 'sdk'
  /** Who answers in this thread (thread-agents.ts); `saved`: the agent saved with it. Absent: only what is saved counts. */
  agentOf?(threadId: string, saved: string | undefined): SaidAgent | { refused: string }
  /**
   * A reason to wait before this thread's start (the host's seal, or its profile for this folder, is not ready), or null: the start goes on.
   * The runner holds the start for it as for the seal, and asks again after `retryMs` (default: the usual hold). It is asked only while the seal is intact. Absent: nothing to wait for (the Mac host's per-folder sandbox, host-gate.ts).
   */
  /** Why the host's seal is not intact, in the host's words (the hold's text); absent: a plain line. */
  sealWhy?(): string
  startGate?(thread: WorkerThread): { why: string; retryMs?: number } | null
  /** One line of record for a control, tried again while the relay refuses it (default: `post`, once). */
  notice?(threadId: string, action: string, text: string): void
  /** Has Claude Code saved this session's transcript? (launch.sessionSaved) */
  sessionSaved(cwd: string, sessionId: string, env: Record<string, string>): boolean
  newSessionId(): string
  /** Writes a new nonce for this start (the hub checks the worker's hello against it) and returns it. */
  nonce(threadId: string): string
  /** The session ended: its nonce and ready file go. */
  release?(threadId: string): void
  maxLive?(): number | null
  /** How many sessions the computer's memory lets stay open while they are in use (cap-room.ts); none: `maxLive` alone. */
  keepLive?(): number | null
  /** Slots held by sessions this runner does not own (the pane engine's live count). */
  liveElsewhere?(): number
  /** Does the pane engine still hold this thread (a session, or a pid)? A start waits for it: one owner at a time. */
  paneHolds?(threadId: string): boolean
  /** Does a message still wait for this thread's session (worker/waiting.ts)? Null, or no such function: unknown, taken as yes. */
  messageWaits?(threadId: string, since?: number): boolean | null
  /** The owner stopped the turn that began at `since`: its messages are done for good (worker/first-reads.ts `endStoppedTurn`). */
  endStoppedTurn?(threadId: string, since: number, pointer: boolean): void
  /** Did the owner tap Go on for the turn that was cut then (worker/waiting.ts)? The message that comes is that tap's. */
  goneOn?(threadId: string, cutAt: string): boolean
  /** Did this thread's session send that reply (worker/waiting.ts)? Null, or no such function: that can't be told. */
  replySent?(threadId: string, reply: { at: number; text: string; to?: string }): boolean | null
  /** Is a card, a set wake or a job in steps of this thread still open (worker/waiting.ts)? True also when that cannot be told. */
  holdsOpen?(threadId: string): boolean
  /** The session id (and a message left owed) handed over between the runtimes (worker-lifecycle/switch.ts): taken at a start, given when a thread goes back to the pane engine. */
  /** Starts a resting session's turn with the message itself (first-turn.ts). None: always with the pointer line. */
  first?: FirstTurnPort
  /** May a turn end at the reply marked as its last (supervisor/main-last-reply.ts)? Asked at each start. None: never. */
  endsAtLastReply?: () => boolean
  handoff?: {
    peek(threadId: string): Handoff | null
    take(threadId: string): Handoff | null
    give(threadId: string, sessionId: string | null, owed: boolean, folder: string | null): void
  }
  store: SdkStore
  /** The company rule that stops this session, as one sentence (default: the managed settings on this computer). */
  companyRule?: CompanyRuleCheck
  /** What buildSdkThreadOptions reads besides the plan (the claude's real file, MCP files). */
  options?: Omit<SdkOptionDeps, 'audit'>
  /** The claude version the pinned SDK was built with (default: its package.json); null: unknown, no warning. */
  pinnedClaudeVersion?(): string | null
  /** Called once at a turn's result with the thread, the result and when the turn started (null: unknown); must not throw (usage/turn-usage.ts). */
  turnUsage?(thread: string, result: SdkMessage, startedAt: string | null | undefined): void
  /** Where each message of the stream is kept for the owner's "Behind the curtain" view (trace.ts); none: not kept. */
  trace?: {
    append(thread: string, msg: unknown): void
    error(thread: string, text: string): void
    /** A session starts: what an earlier one left half done (its streaming text) is cleared. */
    begin?(thread: string): void
  }
  /** Every message of a thread's query, with the session id the entry holds and the query (usage/sdk-usage-recorder.ts). It never throws; none: no usage is recorded. */
  usage?(thread: string, sessionId: string, m: SdkMessage, q: SdkQuery | null, next?: NextMessage): void
  /** The owner's `/compact` was just typed into `q`: `usage` says how it ended (compact-asked.ts). */
  compactAsked?(thread: string, q: SdkQuery): void
  /** Did this thread's turn read an `authentication_failed` that the sign-in line tells (auth-expiry.ts)? Asked once at the result, which then posts no stop line; asking clears it. None: false. */
  signInTold?(thread: string): boolean
  /** Who shows a tool ask to the owner and takes it down again (#172). None: an ask is denied at once, as a session with no callback did. */
  toolAsks?: ToolAskSink
  /** How the child is spawned and its group ended (defaults: node's spawn, /proc, real signals); a test fills what it needs. */
  proc?: SpawnDeps & GroupDeps
  /** The waits of an interrupt, a start, SIGTERM and SIGKILL (group.ts DEFAULT_BOUNDS). */
  bounds?: Partial<GroupBounds>
}
