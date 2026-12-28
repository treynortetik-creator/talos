// Option C: an opt-in dedicated Claude Code session per thread (docs/OPTION-C.md). WP-OC0 owns this file: the thread
// switch, the global `dedicated` settings, the supervisor's `workers.json`, the wake file, the local hub socket lines
// and the constants every side has to agree on. Nothing here starts a process; the bridge and the desktop supervisor
// read it. No thread has its own session until the owner turns that thread's switch on. The master switch (`dedicated.enabled`) is on for a config that never wrote one (the owner, 2026-11-19: "they can't even go look at it"), and is written the first time
// a thread is turned on (`writeSwitchOnFirstUse`): until then routing, and the Mac app, read it as off, and no thread is on its own session (`clearUnswitchedSessions`), so nothing starts that the owner did not turn on.
import { z } from 'zod'
import { CompactWindowRead, CompactWindowStrict } from './compact-window.ts'
import { TABS_WANTED_FILE, WorkerDialog } from './dialog-files.ts'
import { HubPermAck, HubPermOver, HubPermSdk, HubPermToolUse } from './hub-perm-over.ts'
import { CardId, IsoTs, ThreadId } from './ids.ts'
import { MacAppFeatures } from './mac-app-features.ts'
import { ThreadPluginList } from './plugin-name.ts'
import { projectOf } from './projects.ts'
import { SpecHash } from './spec-hash.ts'
import { StatusWaiting } from './status-waiting.ts'
import { StepJobs } from './step-jobs.ts'
import { OfferedAgents, otherAgent } from './thread-agent.ts'
import { clipUnits } from './untrusted.ts'
import { PendingWakes } from './wake-me.ts'
import { WorkerLimitWait } from './worker-limit-wait.ts'
import { WORKER_NEEDS_YOU_KIND_MAX, WorkerNeedsYou, WorkerPointerHold } from './worker-needs-you.ts'
import { WORKERS_UNREADABLE_KEY } from './workers-unreadable.ts'

// ---- the per-thread switch (OPTION-C 9.1) -----------------------------------------------------------------------

/** `shared` = the main session answers (option B, the default). `dedicated` = the thread's own worker session. */
export const ThreadSessionMode = z.enum(['shared', 'dedicated'])
export type ThreadSessionModeT = z.infer<typeof ThreadSessionMode>

/**
 * What runs a thread's session (specs/sdk-ab-thread.md): `cli` = a Claude Code pane (the default; absent reads the same), `sdk` = the
 * Agent SDK runner in the bridge. A value this build cannot read is `cli`. The pane engines skip an `sdk` thread.
 */
export const ThreadRuntime = z.enum(['cli', 'sdk'])
export type ThreadRuntimeT = z.infer<typeof ThreadRuntime>

/** A `--model` value for a worker: `inherit` (same as main) or an alias / model id. Same grammar as ModelValue. */
export const WorkerModel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,79}$/)
/** An effort level (`low` … `max`). Set in the worker's settings file, never with `/effort` (OPTION-C 6.4). */
export const WorkerEffort = z.string().regex(/^[a-z]{1,16}$/)
/** An absolute path with no control characters. The Mac re-checks it on disk (checkWorkerCwd + realpath). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
const NO_CONTROL_ABS = /^\/[^\u0000-\u001f\u007f]*$/
export const AbsolutePath = z.string().max(512).regex(NO_CONTROL_ABS)

export const DEFAULT_IDLE_PARK_MIN = 30

/** Most servers a thread's allow list may name, and the longest name (a `claude.ai <Name>` connector is the long kind). */
export const MCP_ALLOW_MAX = 32
export const MCP_NAME_MAX = 80
/**
 * A server name as Claude Code knows it (`github`, `plugin:x:y`, `claude.ai Gmail`): printable, no spaces at the ends, no
 * commas, and none of the characters that change how text reads or where a line ends (C0 and C1 controls, line and
 * paragraph separators, zero-width marks, bidi marks and overrides).
 */
const MCP_BAD = '\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff,'
const MCP_NAME = new RegExp(`^[^\\s${MCP_BAD}](?:[^${MCP_BAD}]*[^\\s${MCP_BAD}])?$`)
/**
 * The MCP servers a thread's own session may use, besides `talos-app` (which it always has). No list at all means today's
 * behaviour: the session gets whatever Claude Code gives it. A list, even an empty one, means ONLY those. Unique names.
 */
export const McpAllowList = z
  .array(z.string().max(MCP_NAME_MAX).regex(MCP_NAME))
  .max(MCP_ALLOW_MAX)
  // twice by canonical equivalence (NFC), as the Mac's Set compares names: `café` written precomposed and with a combining
  // accent is one name named twice, and the list fails closed there. Only the check normalizes: names stay as written
  .refine((l) => new Set(l.map((n) => n.normalize('NFC'))).size === l.length, { message: 'a server is named twice' })
export type McpAllowListT = z.infer<typeof McpAllowList>
/**
 * As read: a list this build cannot read is the EMPTY list (talos-app only), never "no list". Reading junk as "allow
 * everything" would open a fence a hand edit or a newer build meant to close.
 */
const McpAllowRead = McpAllowList.optional().catch([])

/** What the Mac accepts in a write (`sessionFieldsIssue`). */
export const ThreadSessionOptsStrict = z.object({
  cwd: AbsolutePath.optional(), // absent uses the agent folder
  model: WorkerModel.default('inherit'),
  effort: WorkerEffort.optional(),
  idle_park_min: z.number().int().min(5).max(720).default(DEFAULT_IDLE_PARK_MIN),
  memory: z.boolean().optional(),
  /** The mark of a project and its two settings (projects.ts). */
  project: z.boolean().optional(),
  memory_lookup: z.boolean().optional(),
  agent_folder: z.boolean().optional(),
  /** Since when its thread is its own: set by the Mac alone (projects.ts `stampProjects`). */
  project_since: z.string().max(40).optional(),
  compact_window: CompactWindowStrict,
  mcp_allow: McpAllowList.optional(),
  /** Mac-only (`THREAD_SESSION_OPT_ROWS`): the thread's session may run `errors list` and `errors show`. */
  ops_read: z.boolean().optional(),
  /** Mac-only (`THREAD_SESSION_OPT_ROWS`): the fleet lead (`fleet_send`; fleet messages land here). */
  fleet_lead: z.boolean().optional(),
})

/**
 * What every side reads. Per field: a value this build can't read falls back on its own, so a newer range on one field
 * never costs the others (the folder, the master switch) or fails `config.sync` and `ready`.
 */
export const ThreadSessionOpts = z.object({
  cwd: AbsolutePath.optional().catch(undefined),
  model: WorkerModel.default('inherit').catch('inherit'),
  effort: WorkerEffort.optional().catch(undefined),
  idle_park_min: z.number().int().min(5).max(720).default(DEFAULT_IDLE_PARK_MIN).catch(DEFAULT_IDLE_PARK_MIN),
  memory: z.boolean().optional().catch(undefined),
  /** Read closed, as `projectOf` reads the file: a mark this build cannot read is a project, a setting it cannot read is off. */
  project: z.boolean().optional().catch(true),
  memory_lookup: z.boolean().optional().catch(false),
  agent_folder: z.boolean().optional().catch(false),
  project_since: z.string().max(40).optional().catch(undefined),
  compact_window: CompactWindowRead,
  mcp_allow: McpAllowRead,
  /** A value this build cannot read is absent (off), never on. */
  ops_read: z.boolean().optional().catch(undefined),
  fleet_lead: z.boolean().optional().catch(undefined),
})
export type ThreadSessionOptsT = z.infer<typeof ThreadSessionOpts>

// ---- the global switch -------------------------------------------------------------------------------------------

const GOVERNOR_DEFAULTS = { five_hour: 80, weekly: 85, park_all: 95, on: false }
export const DEFAULT_MAX_LIVE = 3

/** What the Mac accepts in a write (`sessionFieldsIssue`). */
export const DedicatedConfigStrict = z.object({
  enabled: z.boolean().default(false),
  max_live: z.number().int().min(1).max(6).default(DEFAULT_MAX_LIVE),
  governor: z
    .object({
      five_hour: z.number().min(1).max(100).default(GOVERNOR_DEFAULTS.five_hour),
      weekly: z.number().min(1).max(100).default(GOVERNOR_DEFAULTS.weekly),
      park_all: z.number().min(1).max(100).default(GOVERNOR_DEFAULTS.park_all),
      on: z.boolean().default(GOVERNOR_DEFAULTS.on),
    })
    .default(GOVERNOR_DEFAULTS),
  restart_on_update: z.boolean().default(true),
})

const percent = (fallback: number) => z.number().min(1).max(100).default(fallback).catch(fallback)

/**
 * A config from before the brake was off by default has only `off`, and every save wrote `off: false`, chosen or not. Changed
 * numbers are the one sign the brake was wanted, so only those keep it on.
 */
function keepChosenBrake(v: unknown): unknown {
  if (typeof v !== 'object' || v === null || 'on' in v) return v
  const g = v as Record<string, unknown>
  const changed = (['five_hour', 'weekly', 'park_all'] as const).some(
    (k) => typeof g[k] === 'number' && g[k] !== GOVERNOR_DEFAULTS[k],
  )
  return changed && g.off !== true ? { ...g, on: true } : v
}

const GovernorRead = z.object({
  /** No new starts or resumes at or above this 5-hour usage percent. */
  five_hour: percent(GOVERNOR_DEFAULTS.five_hour),
  /** No new starts or resumes at or above this weekly usage percent. */
  weekly: percent(GOVERNOR_DEFAULTS.weekly),
  /** Park every worker after its current turn at or above this percent on either window. */
  park_all: percent(GOVERNOR_DEFAULTS.park_all),
  /** The brake: the three marks above count only when this was switched on (the owner asks the agent; Settings has no row). */
  on: z.boolean().default(GOVERNOR_DEFAULTS.on).catch(GOVERNOR_DEFAULTS.on),
})

/** The limits as read: each falls back on its own (see DedicatedConfig). */
export const DedicatedGovernor = z.preprocess(keepChosenBrake, GovernorRead)

/**
 * As read. Per field, so one value this build can't read (a newer Mac allowing `max_live` 8) never loses the master
 * switch: an app that read that as off would hide the way back to shared. A junk `enabled` is off, never on.
 */
export const DedicatedConfig = z.object({
  /** Master switch. Off: every thread is shared, whatever its own setting says. */
  enabled: z.boolean().default(false).catch(false),
  /** Workers in `live`/`busy`/`starting` at once (C8.2 cap). */
  max_live: z.number().int().min(1).max(6).default(DEFAULT_MAX_LIVE).catch(DEFAULT_MAX_LIVE),
  governor: DedicatedGovernor.default(GOVERNOR_DEFAULTS).catch(GOVERNOR_DEFAULTS),
  /**
   * After an update, restart each running thread session whose launch spec changed (spec-hash.ts), once per spec, resuming its
   * conversation and never cutting a turn. A junk value is on (the default), never a silent off.
   */
  restart_on_update: z.boolean().default(true).catch(true),
})
export type DedicatedConfigT = z.infer<typeof DedicatedConfig>

/** The settings in force for routing: a config without `dedicated` is the all-defaults one, off (see threadSessionsAllowed). */
export function dedicatedSettings(config: { dedicated?: unknown }): DedicatedConfigT {
  const parsed = DedicatedConfig.safeParse(config.dedicated ?? {})
  return parsed.success ? parsed.data : DedicatedConfig.parse({})
}

/**
 * The master switch as the owner sees it, in Settings and on each thread: a config that never wrote one (no `dedicated` at all, every
 * new install) shows it on, so each thread offers its own switch (off). An explicit value is what it says. Whether a thread is
 * routed to its own session is still `threadSessionMode`, which needs the switch WRITTEN on: the Mac app reads a missing one as off.
 */
export function threadSessionsAllowed(config: { dedicated?: unknown }): boolean {
  if (config.dedicated === undefined) return true
  return dedicatedSettings(config).enabled
}

/**
 * A config that never wrote the switch has no thread on its own session: the Mac app reads a missing switch as off, so such a
 * thread never ran, and the owner is shown it off. Read that way everywhere (the bridge on load, reload and every write; the
 * fake Mac), so no later change can start one he never turned on: not an agent card that sends every thread whole, not the
 * switch turned off and on. Turning things off only, so it never needs asking. Unchanged config: the same object.
 */
export function clearUnswitchedSessions<C extends ConfigLike>(config: C): C {
  if (config.dedicated !== undefined || !config.threads.some((t) => t.session === 'dedicated')) return config
  return {
    ...config,
    threads: config.threads.map((t) => (t.session === 'dedicated' ? { ...t, session: 'shared' as const } : t)),
  }
}

/**
 * The patch-time rule that makes the shown switch real (the bridge's `config.patch` and `update`, the fake Mac). `before` is on
 * disk (cleared by clearUnswitchedSessions: no thread on its own session), `after` about to be written, `patch` the change as
 * sent (absent for a tool's `update`). Only when `before` never wrote the switch, and `after` turns a thread on or writes
 * `dedicated`: the switch is written on, unless the patch itself names `dedicated.enabled` (an explicit off stays off). A patch
 * that writes only a limit (`max_live`) would otherwise leave the schema's `enabled: false` behind and hide every thread's switch.
 * Anything else comes back unchanged (the same object).
 */
export function writeSwitchOnFirstUse<C extends ConfigLike>(
  before: ConfigLike,
  after: C,
  patch?: { dedicated?: unknown },
): C {
  if (before.dedicated !== undefined) return after
  const turnedOn = after.threads.some((t) => t.session === 'dedicated' && canBeDedicated(after, t.id))
  if (!turnedOn && after.dedicated === undefined) return after
  const sent = patch?.dedicated
  if (typeof sent === 'object' && sent !== null && 'enabled' in sent && after.dedicated !== undefined) return after
  return { ...after, dedicated: { ...DedicatedConfig.parse(after.dedicated ?? {}), enabled: true } }
}

/** Main's front doors: never dedicated (OPTION-C 9.2), on top of the default thread and any `system` thread. */
export const NEVER_DEDICATED_THREADS = ['general', 'inbox'] as const

type ThreadLike = {
  id: string
  kind: string
  archived?: boolean
  agent?: string | undefined
  parent_id?: string | undefined
  session?: ThreadSessionModeT | undefined
  session_opts?: Partial<ThreadSessionOptsT> | undefined
}
type ConfigLike = { threads: readonly ThreadLike[]; default_thread: string; dedicated?: unknown }

/** May this thread ever have its own session? (The switch is offered only when it may.) */
export function canBeDedicated(config: ConfigLike, threadId: string): boolean {
  const t = config.threads.find((x) => x.id === threadId)
  if (!t || t.kind === 'system' || t.archived) return false
  if (threadId === config.default_thread) return false
  return !(NEVER_DEDICATED_THREADS as readonly string[]).includes(threadId)
}

/**
 * Who answers this thread right now, by config alone: `dedicated` only when the master switch is on, the thread asked
 * for it and it is allowed to. Anything else (unknown thread included) is `shared`. Whether the worker is reachable is
 * the hub's question (OPTION-C 3.2), not this one.
 */
export function threadSessionMode(config: ConfigLike, threadId: string): ThreadSessionModeT {
  const t = config.threads.find((x) => x.id === threadId)
  // another agent's thread is never the main session's, which is Claude: not with the switch off, nor when its own setting was lost
  if (otherAgent(t) !== undefined && !t?.archived) return 'dedicated'
  // nor is a project: with thread sessions off its messages wait
  if (projectOf(t) && canBeDedicated(config, threadId)) return 'dedicated'
  if (!dedicatedSettings(config).enabled) return 'shared'
  if (t?.session !== 'dedicated') return 'shared'
  return canBeDedicated(config, threadId) ? 'dedicated' : 'shared'
}

/**
 * Patch-time rule, on the exact config the bridge is about to write (`after`) against the one on disk (`before`). Only
 * threads this change touches are judged: a thread newly set to `dedicated`, or one that stays dedicated but became
 * ineligible because of this change (made the default thread, turned into a system thread). A config that already
 * breaks the rule never blocks unrelated edits, and a change that only turns things off (`dedicated.enabled: false`, a
 * thread back to `shared`) can never be refused. Archiving is not refused either: `clearArchivedSessions` turns an
 * archived thread back to shared before this runs.
 */
export function dedicatedPatchIssue(before: ConfigLike, after: ConfigLike): string | null {
  for (const t of after.threads) {
    if (t.session !== 'dedicated' || canBeDedicated(after, t.id) || (t.archived && projectOf(t))) continue
    const was = before.threads.find((x) => x.id === t.id)
    const touched = was?.session !== 'dedicated' || canBeDedicated(before, t.id)
    if (touched)
      return `thread "${t.id}" can't have its own session: the default thread, general, inbox and archived threads are always shared`
  }
  return null
}

/** Archived threads are always shared: drop `session` from them (their `session_opts` stay for a restore). A project keeps it (projects.ts). */
export function clearArchivedSessions<C extends { threads: readonly ThreadLike[] }>(config: C): C {
  const kept = (t: ThreadLike) => !t.archived || t.session === undefined || projectOf(t) !== undefined
  if (config.threads.every(kept)) return config
  return {
    ...config,
    threads: config.threads.map((t) => {
      if (kept(t)) return t
      const { session: _s, ...rest } = t
      return rest
    }),
  }
}

/**
 * `Thread.session`, `Thread.session_opts`, `Thread.parent_id` and `AgentConfig.dedicated` are tolerant when READ: a value this build doesn't
 * know falls back on its own, field by field, so a newer config can't make `config.sync` or `ready` unparseable, or a hand edit stop
 * the bridge from loading. The Mac must still refuse junk it would WRITE, so `config.patch` runs this strict check on the
 * merged object first. Returns a reason, or null.
 */
export function sessionFieldsIssue(merged: { threads?: unknown; dedicated?: unknown }): string | null {
  if (merged.dedicated !== undefined && !DedicatedConfigStrict.safeParse(merged.dedicated).success)
    return 'those thread session settings are not valid'
  if (!Array.isArray(merged.threads)) return null
  for (const t of merged.threads as Array<Record<string, unknown>>) {
    if (typeof t !== 'object' || t === null) continue
    // read tolerantly (a value this build can't read is no parent), so a write must refuse it or the thread lands top-level
    if (t.parent_id !== undefined && !ThreadId.safeParse(t.parent_id).success)
      return `thread "${String(t.id)}": the parent is not a thread id`
    if (t.session !== undefined && !ThreadSessionMode.safeParse(t.session).success)
      return `thread "${String(t.id)}": not a session mode`
    if (t.session_opts !== undefined && !ThreadSessionOptsStrict.safeParse(t.session_opts).success)
      return `thread "${String(t.id)}": those session settings are not valid`
    // read tolerantly (a list this build can't read is none), so a write must refuse it or the owner's plugins silently vanish
    if (t.plugins !== undefined && !ThreadPluginList.safeParse(t.plugins).success)
      return `thread "${String(t.id)}": the plugins are not a list of name@marketplace keys`
  }
  return null
}

/**
 * The lexical half of the Mac's `cwd` check (OPTION-C 9.2): absolute, no `.`/`..` segments, under the user's home and
 * not inside `~/.claude` or `$TALOS_APP_HOME`. The bridge runs it on the raw value AND on its realpath (a symlink into
 * `~/.claude` must fail), and also checks that the folder exists. `claudeDir` is where `~/.claude` really is, when it is
 * a symlink itself (stow, chezmoi): that folder is off limits too. Returns a reason, or null when fine.
 */
export function checkWorkerCwd(
  cwd: string,
  roots: { home: string; talosHome: string; claudeDir?: string | null },
): string | null {
  if (!AbsolutePath.safeParse(cwd).success) return 'the folder must be an absolute path'
  const parts = cwd.split('/').slice(1)
  if (parts.some((p) => p === '.' || p === '..')) return 'the folder path must not contain . or .. segments'
  const norm = `/${parts.filter(Boolean).join('/')}`
  const root = (r: string) => r.replace(/\/+$/, '')
  const under = (r: string) => norm === root(r) || norm.startsWith(`${root(r)}/`)
  // only the refused folders ignore case: a Mac's disk is case-insensitive, so `.CLAUDE` is `.claude` there (refusing the other
  // spelling on a case-sensitive disk too costs nothing). "Inside home" and "not home itself" are exact, as the disk spells them.
  const low = norm.toLowerCase()
  const underFold = (r: string) => low === root(r).toLowerCase() || low.startsWith(`${root(r).toLowerCase()}/`)
  if (!under(roots.home) || norm === root(roots.home)) return 'the folder must be inside your home folder'
  if (underFold(`${root(roots.home)}/.claude`) || (roots.claudeDir && underFold(roots.claudeDir)))
    return "the folder can't be inside ~/.claude"
  if (underFold(roots.talosHome)) return "the folder can't be inside the Talos data folder"
  return null
}

// ---- names and constants both sides use ----------------------------------------------------------------------------

/** The one line the supervisor types into a worker. Fixed text: message content never reaches the keyboard. */
export const WORKER_POINTER_TEXT = 'Talos: new message in this thread. Call read_inbound.'

export const SUPERVISOR_HEARTBEAT_MS = 5_000
/** A heartbeat older than this means the supervisor is gone: every dedicated thread falls back to main at once. */
export const SUPERVISOR_STALE_MS = 15_000
/**
 * No `read_inbound` claim this long after the wake → the hub claims the message for main. This is for a session that is alive
 * (live or busy: mid-turn, compacting, or not typeable right now): the owner asked that it get a little longer before main
 * answers for it. A thread with no session at all (failed, stopping, not set up) never waits: main takes it at once.
 */
export const CLAIM_DEADLINE_MS = 10 * 60_000
/** The deadline when the wake had to start or resume the thread's session for this message. */
export const CLAIM_DEADLINE_COLD_MS = 3 * 60_000
/** All workers busy at the cap: hold a new start this long, then fall back to main with `worker_cap`. */
export const CAP_HOLD_MS = 120_000
/** Typing guard: no pointer while an attached tmux client typed within this window. */
export const POINTER_CLIENT_QUIET_MS = 10_000
/** Crash backoff for a live worker, same as main (OPTION-C 2.5). Five crashes in 15 min = `failed: crash_loop`. */
export const WORKER_BACKOFF_S = [2, 5, 15, 30, 60] as const
export const WORKER_CRASH_LOOP = { count: 5, window_s: 15 * 60 } as const

// WORKER_BRIDGE_TOOLS and WORKER_THREAD_LOCKED_TOOLS follow the agent tool table in apps/bridge/src/tools/table.ts.

/** Words a worker's command line must never contain (OPTION-C 4.3). The supervisor's WorkerSpec test checks the same. */
export const WORKER_FORBIDDEN_ARGS = ['--channels', '--dangerously-load-development-channels', '-p', '--print', '--bg']
/** Environment a worker never inherits. Plus every `TELEGRAM_*` (kept as a defence for Macs that still have a Telegram token in their environment) and `IMESSAGE_*` key. */
export const WORKER_STRIPPED_ENV = ['TALOS_APP_BRIDGE', 'MCP_PROTOCOL_NEGOTIATION', 'TELEGRAM_BOT_TOKEN']
export const WORKER_STRIPPED_ENV_PREFIXES = ['TELEGRAM_', 'IMESSAGE_']
/** Set in a worker's environment: the bridge's worker mode and the hooks' role gate key off these. */
export const WORKER_ENV = {
  thread: 'TALOS_APP_WORKER_THREAD',
  role: 'TALOS_SESSION_ROLE',
  roleValue: 'worker',
} as const

// ---- workers.json (supervisor writes, hub reads; OPTION-C 2.2) --------------------------------------------------------

export const WorkerState = z.enum(['off', 'starting', 'live', 'busy', 'parking', 'parked', 'failed', 'stopping'])
export type WorkerStateT = z.infer<typeof WorkerState>
/** States in which the worker holds a slot under `max_live`. */
export const WORKER_LIVE_STATES: readonly WorkerStateT[] = ['starting', 'live', 'busy']

export const WorkerFailure = z.enum([
  'needs_mac', // a dialog at start (workspace trust, login); the owner has to answer it at the Mac
  'resume_missing', // `No session found with ID`; [Start fresh] moves the id to previous_ids
  'crash_loop',
  'start_failed',
  'folder_claimed', // another session works in that folder and no worktree was possible
  'mode_escalation_denied', // the spec would be wider than the main session (see WorkerCeilingAxis); it was not launched
])
/** Which axis of the privilege ceiling a `mode_escalation_denied` failure was over. */
export const WorkerCeilingAxis = z.enum(['permission_mode', 'mcp', 'deny_rules'])
export type WorkerFailureT = z.infer<typeof WorkerFailure>

const clipUnits300 = (s: string): string => clipUnits(s, 300)

const SessionUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

/** The folder, model, effort and MCP list a worker was actually started with (the Mac records it at launch). */
export const WorkerLaunched = z.object({
  cwd: AbsolutePath,
  model: WorkerModel.default('inherit'),
  effort: WorkerEffort.optional().catch(undefined),
  mcp_allow: McpAllowRead,
  compact_window: CompactWindowRead,
  /** The launch spec's hash (spec-hash.ts); missing on an older supervisor's entry (restarted once on update), as is a non-hash. */
  spec_hash: SpecHash.optional().catch(undefined),
  /** The spec hash an update restart was last tried for, written BEFORE the try: never tried twice for the same spec. */
  update_tried_hash: SpecHash.optional().catch(undefined),
  /** The digest of the instructions handed a session outside the agent folder (so an instruction edit alone is told apart); absent in the agent folder and from an older supervisor. */
  instructions_hash: SpecHash.optional().catch(undefined),
  /** The plugins that were switched on (`<name>@<marketplace>`) at this launch: a change restarts the session after its turn. Absent from an older supervisor; not a list reads as missing. */
  plugins: z.array(z.string().max(120)).max(200).optional().catch(undefined),
  /** Present as false when the thread's shared memory was off at this launch; absent: on (also an older supervisor's record). */
  memory: z.boolean().optional().catch(undefined),
  /** `projectKey` of a session started as a project; absent: started as an agent's thread (also an older supervisor's record). */
  project: z.string().max(32).optional().catch(undefined),
})
export type WorkerLaunchedT = z.infer<typeof WorkerLaunched>

/**
 * Why a session is parked or on its way out (`stopped_why`), as the supervisor recorded it at the park or stop: the idle limit,
 * the live cap (another thread needed the slot), the owner (a tap, a park), a crash, an interruption (the Mac or the app went
 * away mid-turn), a restart, the usage governor, or `steer_silence` (Talos ended a silent SDK child to deliver a waiting message; the owner did nothing). A value this build does not know reads as `unknown` for that entry only.
 */
const PANE_STOPPED_WHY = ['idle', 'cap', 'owner', 'crash', 'interrupted', 'restart', 'governor'] as const
export const WORKER_STOPPED_WHY = [...PANE_STOPPED_WHY, 'steer_silence'] as const
export const WorkerStoppedWhy = z.enum([...WORKER_STOPPED_WHY, 'unknown'])
export type WorkerStoppedWhyT = z.infer<typeof WorkerStoppedWhy>
export * from './worker-needs-you.ts'

export const WorkerEntry = z.object({
  state: WorkerState,
  session_id: SessionUuid.nullable().default(null),
  previous_ids: z.array(SessionUuid).max(5).default([]),
  tmux: z.string().regex(/^t-[a-z][a-z0-9_]{0,31}$/),
  pane_pid: z.number().int().nonnegative().default(0),
  cwd: AbsolutePath,
  model: WorkerModel.default('inherit'),
  started_at: IsoTs.nullable().default(null),
  last_turn_at: IsoTs.nullable().default(null),
  parked_at: IsoTs.nullable().default(null),
  restarts: z.array(IsoTs).max(10).default([]),
  error: z
    .object({
      // A code this build does not know (a newer Mac) is `unknown` for THIS entry: it must never make the whole file unreadable,
      // which would take every thread's session down with it.
      code: z.enum([...WorkerFailure.options, 'unknown']).catch('unknown'),
      // clipped to 300 UTF-16 units, never refused: the Mac clips at 300 Characters, which can be more units (audit O3)
      detail: z.string().transform(clipUnits300).optional(),
      /** With `start_failed`: the folder that start did not find (`detail` may be clipped, and the entry can name another folder). */
      folder: AbsolutePath.optional().catch(undefined),
      at: IsoTs,
      /** With `mode_escalation_denied`. An axis this build does not know is dropped, never the file. */
      axis: WorkerCeilingAxis.optional().catch(undefined),
    })
    .nullable()
    .default(null),
  /** The worker's last real activity, saved by the Mac so a relaunched app carries the idle clock on. The bridge only tolerates it. A value that is not a time reads as none. */
  last_active_at: IsoTs.optional().catch(undefined),
  /** The last lines above the input box once the pane has been quiet a while (quiet-lines.ts): the bridge shows them in the app only. */
  quiet_lines: z.array(z.string().max(400)).max(12).optional().catch(undefined),
  /** A known dialog on the pane right now (dialog-files.ts); a value that does not fit reads as none. */
  dialog: WorkerDialog.optional().catch(undefined),
  /** What the running session was started with. The Mac writes it; the bridge only tolerates it. A value that does not fit reads as none. */
  launched: WorkerLaunched.optional().catch(undefined),
  /** The session id a message was last typed into, or the id last retired. Whether `session_id` ever had a turn: the Mac writes and reads it for a pane, the bridge for an SDK session. */
  turn_session: z.string().max(64).optional().catch(undefined),
  // The three below are optional and added late (status that tells the truth): an older reader strips them, and a value this
  // build cannot read is none for this entry only, never an unreadable file. Null reads as none too.
  /** What the session waits on the owner for right now, and since when. */
  needs_you: WorkerNeedsYou.nullish().catch(undefined),
  /** Why it is parked or stopping; cleared when it starts. */
  stopped_why: WorkerStoppedWhy.catch('unknown').nullish(),
  /** When the turn now running began (a message typed into it); cleared when the turn ends. `last_turn_at` is when the last one ended. */
  turn_started_at: IsoTs.nullish().catch(undefined),
  /** Why the session cannot take the owner's message right now (see WorkerPointerHold). A value that does not fit reads as none. */
  pointer_hold: WorkerPointerHold.nullish().catch(undefined),
  /** Claude Code's own wait at a usage limit, first seen on the pane (worker-limit-wait.ts). A value that does not fit reads as none. */
  limit_wait: WorkerLimitWait.nullish().catch(undefined),
  /** When the plan's limit that cut the last turn of an SDK session resets; gone when a turn runs again. */
  limit_reset: IsoTs.nullish().catch(undefined),
  /**
   * An SDK session's turn that a crash or a restart cut in the middle of its work. `goes_on`: the session goes on with it by itself, so
   * its run has not ended. Otherwise the owner is asked, and `why` is a fixed word for the reason. Gone with the next message.
   * `turn`: when that turn began, the same on two Macs that both have it (a copy of the agent was made while it ran).
   */
  cut_turn: z
    .object({
      at: IsoTs,
      goes_on: z.boolean(),
      why: z.string().max(20).optional(),
      turn: IsoTs.optional().catch(undefined),
    })
    .nullish()
    .catch(undefined),
  /** When a newer message ended that question, and the thread was told so: what was read before is not reported again. */
  cut_left: IsoTs.nullish().catch(undefined),
  /**
   * What runs this entry: `sdk` = an Agent SDK session inside the bridge (apps/bridge/src/sdk-thread/), no tmux pane; absent = a
   * Claude Code pane, as always. An older reader strips the key (it is not in its schema) and reads the entry as a pane that is
   * not there; a value this build does not know reads as none.
   */
  runtime: z.literal('sdk').optional().catch(undefined),
})
export type WorkerEntryT = z.infer<typeof WorkerEntry>

export const WorkersFile = z.object({
  v: z.literal(1),
  supervisor: z.object({
    pid: z.number().int().nonnegative(),
    heartbeat_at: IsoTs,
    /** This supervisor can host workers (OC3 and later). The app shows the switch only when it is true. */
    workers_supported: z.boolean().default(false).catch(false),
    /** This Mac app checks a sub-thread's folder is inside its parent's before every start; until it says so, no thread gets a parent. */
    subthreads_supported: z.boolean().default(false).catch(false),
    /** This Mac app also starts a dedicated sub-thread in an existing folder outside its parent's; without it that is refused. */
    subthreads_own_folder: z.boolean().default(false).catch(false),
    /** This supervisor also starts a dedicated sub-thread with no folder, or its parent's own, in the parent's folder; without it that is refused. */
    subthreads_shared_folder: z.boolean().default(false).catch(false),
    /** This supervisor also starts a dedicated sub-thread with a folder of its own under a parent with none (judged against the agent folder, the parent's rules carried over); without it that is refused. */
    subthreads_folderless_parent: z.boolean().default(false).catch(false),
    /** This supervisor starts a project as one (projects.ts); without it no thread becomes a project. */
    projects: z.boolean().default(false).catch(false),
    /**
     * This supervisor's reader takes `workers/<id>/control` (WORKER_FILES.control) before `wake`. The bridge writes an owner's tap
     * there only when this is true; absent (an older supervisor) or false, it writes the tap into `wake` as it always did, so no
     * tap is ever left in a file nobody reads.
     */
    reads_control: z.boolean().default(false).catch(false),
    nyx_agents: z.boolean().default(false).catch(false), // this supervisor adds the Nyx entry to the sessions it launches; absent (the Mac app today): no "Add Nyx to agents"
    app_features: MacAppFeatures, // what the Mac app itself can do (mac-app-features.ts); absent: an app up to 0.1.45, or another supervisor
    /** The pane pid of main's session (diagnostics). */
    main_pane_pid: z.number().int().nonnegative().default(0),
    /** Main's own dialog on its pane right now (the development-channels warning), published here because Main has no thread entry. A value that does not fit reads as none. */
    main_dialog: WorkerDialog.optional().catch(undefined),
  }),
  threads: z.record(ThreadId, WorkerEntry).default({}),
})
export type WorkersFileT = z.infer<typeof WorkersFile>

/**
 * Parses `workers.json` text. A torn, unreadable or wrong-version file is `null` and the hub treats the supervisor as
 * down (every dedicated thread falls back to main); it never guesses at a partial file.
 */
export function parseWorkersFile(text: string): WorkersFileT | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const res = WorkersFile.safeParse(raw)
  return res.success ? res.data : null
}

/** workers.json as the hub reads it: every entry it could read, and the threads whose own session it must not count on. */
export type WorkersReadT = WorkersFileT & { unavailable: string[] }

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Reads `workers.json` for the hub entry by entry (protocol audit O3; the contract is workers-unreadable.ts). An entry of
 * `threads` this build cannot read, and a thread set aside under `unreadable_threads`, is listed in `unavailable`: that
 * thread's session is neither "off" nor started on a guess, and every other thread reads as written. The whole file is
 * `null` (the supervisor reads as down) only where WORKERS_FILE_REFUSED_WHEN says, or when `supervisor` cannot be read.
 * A writer reads with parseWorkersFile instead, which stays all-or-nothing so a save never drops an entry it could not read.
 */
export function readWorkersFile(text: string): WorkersReadT | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!isPlainObject(raw) || raw.v !== 1 || !isPlainObject(raw.threads)) return null
  const aside = raw[WORKERS_UNREADABLE_KEY]
  if (aside !== undefined && !isPlainObject(aside)) return null
  const head = WorkersFile.safeParse({ ...raw, threads: {} })
  if (!head.success) return null
  const threads: Record<string, WorkerEntryT> = {}
  const unavailable = new Set<string>()
  for (const [id, e] of Object.entries(raw.threads)) {
    if (!ThreadId.safeParse(id).success) continue // not a thread: nothing can route to it
    const r = WorkerEntry.safeParse(e)
    if (r.success) threads[id] = r.data
    else unavailable.add(id)
  }
  for (const id of Object.keys(aside ?? {})) if (ThreadId.safeParse(id).success) unavailable.add(id) // `K#` is not an id
  return { ...head.data, threads, unavailable: [...unavailable] }
}

/** Is the supervisor alive by its heartbeat? A future timestamp (clock skew) older than the window counts as fresh. */
export function supervisorFresh(file: WorkersFileT | null, now: number): boolean {
  if (!file) return false
  const at = Date.parse(file.supervisor.heartbeat_at)
  return Number.isFinite(at) && now - at < SUPERVISOR_STALE_MS
}

// The wake file's schema lives in wake-file.ts (moved out to keep this file under 1,000 lines); re-exported for its readers.
export { WAKE_COMMAND_MAX, WakeFile, type WakeFileT } from './wake-file.ts'

/**
 * Files under `$TALOS_APP_HOME/workers/<thread>/`: `wake`, `control`, `command` and `stop` (hub writes, supervisor consumes and deletes), `nonce` (the
 * supervisor writes it before each start, 0600, and passes the same value in the worker's env as
 * TALOS_APP_WORKER_NONCE; the hub refuses a `hello` without it), `ready` (hub writes it on a good `hello`; the
 * supervisor's start is done when it appears), `mcp.json` and `WORKER.md` (supervisor / main).
 */
export const WORKER_FILES = {
  wake: 'wake',
  // a control the owner tapped (park, resume, restart, fresh; the same WakeFile shape), apart from `wake` so a message pointer
  // written after it can never replace it (BSUP-5). The reader takes it before `wake`, in the same tick.
  control: 'control',
  command: 'command', // the owner's slash command for an SDK thread (#1821): apart from `control`, so no tap or message replaces it
  stop: 'stop', // the owner's Stop for one, likewise. Only the SDK runner reads these two
  nonce: 'nonce',
  ready: 'ready',
  // the hub's word that a session said hello that the record cannot place (a parked or failed entry with no pane): the supervisor only
  // looks at that thread's pane (worker-repair.ts) and deletes the file. It names nothing and asks for nothing else.
  look: 'look',
  // the hub's word that the session was told of its waiting messages at the end of a turn (hub/turn-end.ts): the Mac drops the typed line
  // it owes until exactly the time named here, and deletes the file
  handed: 'handed',
  // Needs-you prompts (dialog-files.ts): the card's state for the Mac, the signed answer to press and the Mac's result
  dialogCard: 'dialog-card.json',
  dialogAnswer: 'dialog-answer.json',
  // Main's own answer (the development-channels card): apart from a worker's, which can sit on the same default thread
  mainDialogAnswer: 'main-dialog-answer.json',
  dialogResult: 'dialog-result.json',
  // the Mac's own record of the signed taps it has acted on, so a copy of one is refused after a relaunch too
  dialogProofsUsed: 'dialog-proofs-used.json',
  mainDialogProofsUsed: 'main-dialog-proofs-used.json',
  // the bridge's record of the capped wakes it wrote (writeWake), for its up-front check when the reader keeps no state. 0600
  wakeWritten: 'wake-written.json',
  // the reader's own record (wake-decision.ts WakeState): the capped wakes it carried out. 0600
  wakeState: 'wake-state.json',
  // the bridge's words (dialog-files.ts): the Mac may walk an ask's other tabs; a permission hook's card is open (HOOK_CARD_FILE)
  tabsWanted: TABS_WANTED_FILE,
  hookCard: 'hook-card.json',
} as const
export const WORKER_NONCE_ENV = 'TALOS_APP_WORKER_NONCE'

export const WorkerReady = z.object({
  v: z.literal(1),
  thread_id: ThreadId,
  pid: z.number().int().positive(),
  session_id: z.string().max(64).optional(),
  at: IsoTs,
})
export type WorkerReadyT = z.infer<typeof WorkerReady>

// ---- the hub socket (`$TALOS_APP_HOME/hub.sock`, JSON lines; OPTION-C 5.1) ------------------------------------------

/** The worker's bridge runs the Schedules tools over the hub (`rpc`) and can be handed a `schedule_run`. */
export const HUB_FEATURE_SCHEDULES = 'schedules/1'

export const HUB_MAX_LINE_BYTES = 300 * 1024

/** worker → hub. The hub accepts `hello` only from a pid in the recorded pane's process group. */
export const HubHello = z.strictObject({
  t: z.literal('hello'),
  thread_id: ThreadId,
  session_id: z.string().min(1).max(64).optional(),
  pid: z.number().int().positive(),
  nonce: z.string().min(16).max(64),
  /** What this worker's bridge can do beyond the first hub (HUB_FEATURE_*). Absent from an older worker; unknown names are ignored. */
  features: z.array(z.string().max(40)).max(20).optional(),
})
/** worker → hub: a reply/attach/card/status frame the worker built. The hub re-validates thread, size and schema. */
export const HubOut = z.strictObject({
  t: z.literal('out'),
  frame: z.looseObject({ type: z.string(), id: z.string() }),
})
/**
 * worker → hub (P1, WP-OC5): what the Talos mod in a worker reports, forwarded per scope. Loose on purpose: the hub
 * re-parses each part with the session schemas, so a newer mod's extra fields never break an older hub.
 */
export const HubMod = z.strictObject({
  t: z.literal('mod'),
  state: z.looseObject({}).optional(),
  inventory: z.looseObject({}).optional(),
  results: z.array(z.looseObject({})).max(20).optional(),
})
/**
 * The tools a thread session cannot run in its own process because they need main's live bridge (the Schedules service and
 * its Chronos, and the settings cards `config_propose` draws): it asks the hub, and the hub answers as the thread the connection proved, never one the request names.
 */
export const HUB_RPC_TOOLS = [
  'schedules_list',
  'schedule_propose',
  'schedule_run_start',
  'schedule_run_done',
  'config_propose',
  'request_secret',
  'wake_me',
  'job_steps',
  // files and pages a key-less thread session has the main bridge send (R0754 step 1b; hub/worker-files.ts)
  'media_put',
  'voice_put',
  'page_begin',
  'page_chunk',
  'page_end',
] as const
export const HUB_RPC_MAX_TEXT = 100_000
/** worker → hub: run one of HUB_RPC_TOOLS. `tool` is a plain string so a newer worker's tool is refused as one answer, not dropped. */
export const HubRpc = z.strictObject({
  t: z.literal('rpc'),
  id: z.string().min(1).max(64),
  tool: z.string().min(1).max(40),
  args: z.looseObject({}),
})
/**
 * hook → hub: the kit's PermissionRequest hook (kit/hooks/permission-relay.py) asks for a permission card on the phone and
 * waits for the owner's answer. One request per connection; the connection needs no `hello`. WHO is asking is proven here,
 * never named: with `thread_id` the hub requires that thread's supervisor nonce and a `pid` inside the recorded pane's
 * process group (the same proof as `hello`), and the card goes to that thread; without it the request is the main session's
 * and the card goes to the default thread. Loose on purpose: a newer hook's extra fields never break an older hub.
 */
export const HubPerm = z
  .looseObject({
    t: z.literal('perm'),
    id: z.string().min(1).max(64),
    thread_id: ThreadId.optional(),
    pid: z.number().int().positive().optional(),
    nonce: z.string().min(16).max(64).optional(),
    tool_name: z.string().min(1).max(4096),
    tool_input: z.unknown().optional(),
    /** Claude Code's session id and working folder; only the folder is shown (on a main-session card, to say who asked). */
    session_id: z.string().max(100).optional(),
    cwd: z.string().max(1000).optional(),
    /** The session's permission mode as Claude Code's hook input names it. Optional: an older hook sends none, and no line says why a card asked. */
    permission_mode: z.string().max(30).optional(),
    /**
     * The rule Claude Code offered for "Allow for this session", already kept down to what the card may show (the hook's own checks;
     * the bridge checks again with `cleanSessionRules`). Only the words on the card come from it: the hook prints its own stored copy. Optional.
     */
    suggest: z
      .object({ rules: z.array(z.object({ tool: z.string().max(640), content: z.string().max(1600) })).max(3) })
      .optional()
      .catch(undefined),
  })
  .extend({ ...HubPermToolUse, ...HubPermSdk })
export type HubPermT = z.infer<typeof HubPerm>
/**
 * hook → hub: the kit's action rules (kit/hooks/action-rules.py, audit item 28). An "ask first" rule's approval is the owner's
 * signed tap on a card that shows the exact call, never anything a session writes. Proof of WHO is asking is the same as `perm`
 * (a thread session's nonce and pane pid; none for main). One request per connection, no `hello`.
 *   `ask_rule`  `approve`: raise (or wait on) the "Allow once" card for this call and wait for the tap.
 *   `rule_take` the PreToolUse check: take the one-use approval for exactly this call, if the owner gave one, or go ahead for a
 *               send kind the owner always allows. The kind is never in the line: the bridge decides it from the shipped rules.
 */
const HubRuleCall = {
  id: z.string().min(1).max(64),
  thread_id: ThreadId.optional(),
  pid: z.number().int().positive().optional(),
  nonce: z.string().min(16).max(64).optional(),
  rule: z.string().min(1).max(80),
  tool_name: z.string().min(1).max(4096),
  tool_input: z.unknown().optional(),
  cwd: z.string().max(1000).optional(),
}
export const HubAskRule = z.looseObject({
  t: z.literal('ask_rule'),
  ...HubRuleCall,
  why: z.string().max(300).optional(),
  /** How long this request waits for the tap; the card itself stays open after it gives up. */
  wait_ms: z.number().int().min(0).max(3_600_000).optional(),
})
export type HubAskRuleT = z.infer<typeof HubAskRule>
export const HubRuleTake = z.looseObject({ t: z.literal('rule_take'), ...HubRuleCall })
export type HubRuleTakeT = z.infer<typeof HubRuleTake>
/**
 * hook → hub: a rule file of the kit's action rules could not be read, so the hook is asking (denying, unattended) about every call
 * until it is fixed. The bridge posts ONE plain notice to the owner's thread per file and content hash; it writes the words itself
 * from these fields, so nothing a session sends is ever shown as text. Proof of who asks is the same as `perm`.
 */
export const HubRuleNotice = z.looseObject({
  t: z.literal('rule_notice'),
  id: z.string().min(1).max(64),
  thread_id: ThreadId.optional(),
  pid: z.number().int().positive().optional(),
  nonce: z.string().min(16).max(64).optional(),
  file: z.enum(['shipped', 'user']),
  line: z.number().int().min(1).max(1_000_000).optional(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  unattended: z.boolean().optional(),
})
export type HubRuleNoticeT = z.infer<typeof HubRuleNotice>
export const HubWorkerLine = z.discriminatedUnion('t', [
  HubHello,
  HubOut,
  HubMod,
  HubRpc,
  HubPerm,
  HubPermOver,
  HubPermAck,
  HubAskRule,
  HubRuleTake,
  HubRuleNotice,
])
export type HubWorkerLineT = z.infer<typeof HubWorkerLine>

/** hub → worker. */
export const HubWelcome = z.strictObject({ t: z.literal('welcome'), thread_id: ThreadId })
export const HubAck = z.strictObject({
  t: z.literal('ack'),
  frame_id: z.string().max(64),
  state: z.enum(['sent', 'queued', 'refused']),
  code: z.string().max(40).optional(),
  message: z.string().max(300).optional(),
})
export const HubRefused = z.strictObject({
  t: z.literal('refused'),
  code: z.string().max(40),
  message: z.string().max(300),
})
/** hub → worker (P1, WP-OC5): session controls routed to this worker's mod. Each control is re-checked by the mod. */
export const HubControls = z.strictObject({
  t: z.literal('controls'),
  controls: z.array(z.looseObject({})).max(20).default([]),
})
/** hub → worker: the answer to one `rpc`. `ok:false` is the tool's own refusal or failure, in words for the agent. */
export const HubRpcResult = z.strictObject({
  t: z.literal('rpc_result'),
  id: z.string().min(1).max(64),
  ok: z.boolean(),
  text: z.string().max(HUB_RPC_MAX_TEXT),
})
/**
 * hub → hook: the answer to one `perm`. `allow` and `deny` are the owner's own signed answer to the card; `none` is
 * "no decision" (the relay is off, the request was refused, the owner never answered, the card was closed). A hook acts on
 * the exact words `allow` and `deny` only, so any other value, or a newer hub's new one, reads as `none`.
 */
export const HubPermResult = z.looseObject({
  t: z.literal('perm_result'),
  id: z.string().min(1).max(64),
  decision: z.string().max(20),
  reason: z.string().max(300).optional(),
  /** The owner's words with a `deny` (already cleaned, at most 300 characters; the hook cleans again). Never with anything else. */
  note: z.string().max(400).optional(),
  /** With an `allow` only: the owner's signed tap chose "Allow for this session". The hook then prints its own stored rule; nothing here names one. */
  session: z.literal(true).optional().catch(undefined),
  /** With `session`: the hash the owner signed (permission.ts `sessionRulesHash`). The hook compares it with its own stored rules. */
  session_hash: z.string().max(100).optional().catch(undefined),
  /** With `decision: "answer"` only (an open AskUserQuestion): answer by the question's position ("0", "1"); the hook maps it to its own text. An older hook reads `answer` as none. */
  answers: z.record(z.string().max(1000), z.string().max(4000)).optional().catch(undefined),
  /** With `answers`: the option's index where the owner tapped one; the asker returns its own label. No `catch`: a line with an unreadable one is refused. */
  choices: z.record(z.string().max(20), z.number().int().min(0).max(100)).optional(),
  /** With an `allow` only: the card showed what the yes opens. An older hub does not know that part, and then the asker takes no yes. */
  opens: z.literal(true).optional().catch(undefined),
  /** With `none` when the owner did not answer in time: the card that ran out. It only names the call for the agent; it allows nothing. */
  card_id: CardId.optional().catch(undefined),
})
export const HubHubLine = z.discriminatedUnion('t', [
  HubWelcome,
  HubAck,
  HubRefused,
  HubControls,
  HubRpcResult,
  HubPermResult,
])
export type HubHubLineT = z.infer<typeof HubHubLine>

// ---- what the app sees (bridge → relay → app) -------------------------------------------------------------------------

// Forward compatibility: the app drops any frame that fails to parse, and a cached PWA outlives every bridge. So nothing
// in the status may fail on a value a newer Mac adds: an unknown state, failure or governor reading becomes `unknown`, a
// field this build can't read is dropped, and `ready.workers_status` as a whole falls back to absent (frames.ts).
export const GovernorState = z.enum(['ok', 'paused', 'park_all', 'off', 'unknown']).catch('unknown')
export const WorkerStatusState = z.enum([...WorkerState.options, 'unknown']).catch('unknown')
export type WorkerStatusStateT = z.infer<typeof WorkerStatusState>
export const WorkerStatusFailure = z.enum([...WorkerFailure.options, 'unknown']).catch('unknown')

/** What a session waits on the owner for, as `workers.status` carries it: a known prompt name or "a prompt", since when. */
export const StatusNeedsYou = z.object({
  kind: z.string().min(1).max(WORKER_NEEDS_YOU_KIND_MAX),
  since: IsoTs,
  step: z.string().min(1).max(300).optional().catch(undefined),
  resets_at: IsoTs.optional().catch(undefined),
})
export type StatusNeedsYouT = z.infer<typeof StatusNeedsYou>

export const WorkerStatusItem = z.object({
  runtime: ThreadRuntime.optional().catch(undefined),
  thread_id: ThreadId,
  state: WorkerStatusState,
  model: WorkerModel.optional().catch(undefined),
  cwd: AbsolutePath.optional().catch(undefined),
  last_turn_at: IsoTs.optional().catch(undefined),
  parked_at: IsoTs.optional().catch(undefined),
  error: WorkerStatusFailure.optional(),
  // Optional status details preserve compatibility with older bridges and pages.
  /** When the failure was recorded. */
  error_at: IsoTs.optional().catch(undefined),
  /** With `start_failed`: it did not start because its folder (`cwd`) was not there. An older page strips it, an older bridge sends none. */
  folder_missing: z.literal(true).optional().catch(undefined),
  /** With any other `start_failed`: why, and what to do, in words for the person (never a path); `start_detail` is the reason as it was recorded, without keys, for behind Details. */
  start_why: z.string().min(1).max(400).optional().catch(undefined),
  start_detail: z.string().min(1).max(300).optional().catch(undefined),
  /** What the session waits on the owner for: `kind` one of WORKER_NEEDS_YOU_KINDS, else "a prompt"; `step` what to do at the Mac when "answer it" is wrong. */
  needs_you: StatusNeedsYou.optional().catch(undefined),
  stopped_why: WorkerStoppedWhy.optional().catch(undefined),
  /**
   * The deaf-thread alarm (deaf-thread.ts): Talos has not been able to type into this session for `minutes`, and refused
   * `refusals_1h` keys in the hour. Present only while it holds; an older page strips it, an older bridge sends none.
   */
  deaf: z
    .object({ minutes: z.number().int().min(1).max(100_000), refusals_1h: z.number().int().min(0).max(1_000_000) })
    .optional()
    .catch(undefined),
  started_at: IsoTs.optional().catch(undefined),
  turn_started_at: IsoTs.optional().catch(undefined),
  /** Crash restarts in the hour before `at`. */
  restarts_1h: z.number().int().min(0).max(10).optional().catch(undefined),
  /** The session's own pending `wake_me` timers, soonest first (at most WAKE_STATUS_MAX), and how many there are in all. */
  wakes: PendingWakes.optional().catch(undefined),
  wakes_total: z.number().int().min(0).max(10_000).optional().catch(undefined),
  waiting: StatusWaiting.optional().catch(undefined), // parked for the owner's choice; an older page strips it, an older bridge sends none
})
export type WorkerStatusItemT = z.infer<typeof WorkerStatusItem>

/** The saved chat and shared threads shown together before the owner confirms a rewind. */
export const MainRewind = z.strictObject({
  epoch: z.uuid(),
  thread_id: ThreadId,
  through: z.number().int().positive(),
  shared: z
    .array(
      z.strictObject({ thread_id: ThreadId, name: z.string().min(1).max(40), through: z.number().int().positive() }),
    )
    .max(40),
})

/** The same threads get a warning in the dialog and a gray interval in their chat. */
export function sharedRewinds(shared: z.infer<typeof MainRewind>['shared'], after: number) {
  return shared.filter((thread) => thread.through > after)
}

/** The thread-session picture for the app (`workers.status`, and `ready.workers_status`). */
export const WorkersStatus = z.object({
  /** The bridge routes dedicated threads AND a supervisor that can host workers is running. The switch needs both. */
  supported: z.boolean(),
  supervisor_online: z.boolean(),
  threads: z.array(WorkerStatusItem).max(40),
  governor: z.object({ state: GovernorState, resets_at: IsoTs.optional().catch(undefined) }),
  at: IsoTs,
  app_features: MacAppFeatures, // what the Mac app itself can do (mac-app-features.ts); absent: not known, empty: none
  /** Main's own prompt at the Mac (main-restart-check.json `needs_you`, while fresh); none from an older bridge or when unreadable. */
  main_needs_you: StatusNeedsYou.optional().catch(undefined),
  /** Main's own pending `wake_me` timers (and those of a thread that has gone back to main), like `threads[].wakes`. */
  main_wakes: PendingWakes.optional().catch(undefined),
  main_wakes_total: z.number().int().min(0).max(10_000).optional().catch(undefined),
  /** The open jobs with several steps, of every thread (step-jobs.ts); none from an older bridge. */
  jobs: StepJobs.optional().catch(undefined),
  /**
   * This bridge runs the `rewind` action of `thread.session.control` (REWIND_FEATURE is the relay's half). An older bridge sends none and
   * refuses the action. Here and not in the bridge's hello, whose features list is full (FEATURES_MAX).
   */
  rewind: z.literal(true).optional().catch(undefined),
  main_rewind: MainRewind.optional().catch(undefined),
  /** This bridge saves a key the owner pasted (`secret.keys` op `new`; SECRET_NEW_FEATURE is the relay's half). Here for the same reason. */
  save_key: z.literal(true).optional().catch(undefined),
  /** This Mac counts and copies a dropped folder (`files.folder`). Here for the same reason as `rewind`. */
  folder_drop: z.literal(true).optional().catch(undefined),
  /** This bridge takes `thread.warm` (THREAD_WARM_FEATURE is the relay's half). Here for the same reason as `rewind`. */
  warm: z.literal(true).optional().catch(undefined),
  /** Who can answer a new thread on this Mac, Claude included (thread-agent.ts). Absent: Claude alone, and nothing is asked. */
  agents: OfferedAgents,
  /** This Mac can sign in to another agent (`agent.signin`): Settings has Other agents. Here for the same reason as `rewind`. */
  agent_signin: z.literal(true).optional().catch(undefined),
})
export type WorkersStatusT = z.infer<typeof WorkersStatus>

/** How many thread sessions' states the relay keeps for `ready` and the bridge sends (the config allows 40 threads). */
export const MAX_THREAD_SESSION_STATES = 40

/**
 * A thread session's own `session.state`, as `ready.thread_session_states` carries it (docs/OPTION-C.md 9.3). The state
 * is loose here so an app parses it with `SessionState` itself and a newer field never makes `ready` fail.
 *
 * Rule: a `session.state` with `scope` set (a worker's) goes out only once the relay lists `thread-sessions/1`; an
 * older app's strict SessionState refuses a scoped one. Main's state never carries `scope`.
 */
export const ThreadSessionStateItem = z.object({
  thread_id: ThreadId,
  state: z.looseObject({ session_id: z.string().min(1).max(64) }),
})

/** Bridge feature: it routes dedicated threads (hub, read_inbound, deadlines). The app hides the switch without it. */
export const THREAD_SESSIONS_FEATURE = 'thread-sessions/1'
