// What the thread-session manager (workers.ts) is given by the supervisor (P3d2, part 4): the dedicated threads as config.json
// has them, and each start's plan, built by worker-spec.ts and checked by its validateSpec against what the supervisor itself
// knows (Trusted): the Talos home, Main's ceiling read now, the claude it resolved, and the folder it checked on its own. A thread
// with an MCP allow list (session_opts.mcp_allow) gets its plan from worker-mcp.ts, written before the launch (P3d3, part 7).
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  AUTO_CONTINUE_AT_LIMIT_DEFAULT,
  dedicatedSettings,
  otherAgent,
  projectOf,
  SPEC_HASH_PATTERN,
  ThreadPluginList,
  ThreadSessionOpts,
  threadSessionMode,
  type WorkerPlan,
  type WorkerPlanRequest,
  type WorkerThread,
} from '@talos-app/protocol'
import { workerAlwaysRules } from '../always-rules.ts'
import { ensureDir, writeFileAtomic } from '../fsutil.ts'
import { planOsSandbox, SWITCH_UNREADABLE_NOTE } from '../guards/os-sandbox.ts'
import { PATH_ALLOW, PATH_EDIT_OFF_LINE } from '../guards/os-sandbox-folder.ts'
import { mcpConfigFiles } from '../guards/os-sandbox-mcp.ts'
import { addedMcpServers } from '../mcp-added/store.ts'
import { effectiveRuntime, readSdkDefault } from '../sdk-thread/default-runtime.ts'
import { workerDir } from '../worker/files.ts'
import {
  FIX,
  PROJECT_CHECK_FILE,
  projectCheckText,
  type SettingsFolder,
  sessionSettingsFolders,
  sessionSettingsProblem,
  writeProjectCheck,
} from '../worker/project-settings.ts'
import { folderChain, sessionFilesProblem } from '../worker/session-files.ts'
import { type KnownFolders, knownFolders } from './folder-record.ts'
import { claimLeftOut, claimOnce, mcpLeftOutLine } from './launch-notes.ts'
import { INSTRUCTIONS_ENTRY, instructionsDigest, type LaunchSpecInputs, launchSpecHash } from './launch-spec.ts'
import { writeLockedMcp } from './locked-mcp.ts'
import { mainAutoMemory } from './main-auto-memory.ts'
import { bypassRuledOut, mainMode } from './main-mode.ts'
import { lockProbe, type ProjectLock, projectLock, writeProjectLock } from './project-lock.ts'
import { closedRules, closedToProject, projectFolderProblem } from './project-start.ts'
import { settingsFilesProblem } from './settings-files.ts'
import { existingSubThreadFolder, prepareSubThreadFolder, strictlyInside } from './sub-thread-folder.ts'
import { workerAllowRules } from './worker-allow.ts'
import { prepareWorkerFolder, stateWhere } from './worker-folder-prep.ts'
import { type HookPlace, hookSharedState, STATE_FILES, STATE_HOOK } from './worker-hook.ts'
import { threadHook } from './worker-hook-start.ts'
import { unreadOpts, workerLaunch } from './worker-launch-plan.ts'
import {
  claudeJsonHome,
  globalConfigFiles,
  pluginServers,
  threadPluginSplit,
  visibleMcpNames,
  type WorkerMcpPlan,
  WorkerMcpWriteError,
  writableFolder,
  writeWorkerMcp,
} from './worker-mcp.ts'
import {
  agentScriptDenyRules,
  type CeilingAxis,
  FOLDER_NOT_NAMEABLE,
  fenceSafe,
  lastFlagValue,
  type MainCeiling,
  type MainSettings,
  mainDenyRules,
  mainNarrowedMode,
  mainSettings,
  managedSettings,
  realOrNull,
  settingSources,
  settingsFileRules,
  workerFolderProblem,
} from './worker-policy.ts'
import { threadRules, workerPreamble } from './worker-preamble.ts'
import {
  buildWorkerSpec,
  cleanMcpEntry,
  PERMISSION_FLAGS,
  validateSpec,
  type WorkerInputs,
  WorkerSpecRefused,
} from './worker-spec.ts'
import { effectiveOpts, ownOpts, subLaunch } from './worker-subthreads.ts'
import { threadMcp, threadSystemPrompt } from './worker-thread-plan.ts'

type RawThread = {
  id?: unknown
  name?: unknown
  kind?: unknown
  archived?: unknown
  session?: unknown
  session_opts?: unknown
  parent_id?: unknown
  plugins?: unknown
  runtime?: unknown
  agent?: unknown
}

/** The thread's own `plugins` list, when it is one the schema reads (a list it cannot read is none: the launch is as before). */
const ownPlugins = (t: { plugins?: unknown }): { threadPlugins?: string[] } => {
  const r = ThreadPluginList.safeParse(t.plugins)
  return r.success ? { threadPlugins: r.data } : {}
}

const isRawObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Dedicated sessions with their resolved runtime and launch settings. A failed read keeps the manager's last good list. */
export function dedicatedThreads(
  raw: unknown,
  agentDir: string,
  sdkDefault = readSdkDefault(raw),
): WorkerThread[] | null {
  const c = raw as { threads?: unknown; default_thread?: unknown; dedicated?: unknown } | null
  if (!c || !Array.isArray(c.threads) || typeof c.default_thread !== 'string') return null
  const threads = (c.threads as RawThread[]).filter(
    (t) => t && typeof t.id === 'string' && typeof t.kind === 'string',
  ) as Array<RawThread & { id: string; kind: string }>
  // the shape threadSessionMode reads; the values are judged there (an unknown session mode reads as shared)
  const like = {
    threads: threads.map((t) => ({
      id: t.id,
      kind: t.kind,
      ...(t.archived === true ? { archived: true } : {}),
      agent: otherAgent(t),
      ...(projectOf(t) ? { session_opts: { project: true } } : {}),
      session: t.session as Parameters<typeof threadSessionMode>[0]['threads'][number]['session'],
    })),
    default_thread: c.default_thread,
    dedicated: c.dedicated,
  }
  const all = (c.threads as unknown[]).filter(isRawObject)
  const out: WorkerThread[] = []
  for (const t of threads) {
    if (threadSessionMode(like, t.id) !== 'dedicated') continue
    const runtime = effectiveRuntime(c, t, sdkDefault)
    const opts = ThreadSessionOpts.safeParse(t.session_opts ?? {})
    // a sub-thread (any parent_id that is there, even one that cannot be read): the Mac's rules (worker-subthreads.ts). Its
    // folder is its own, never its parent's; its model, effort and MCP list are the effective ones; its idle time its own
    const agent = otherAgent(t)
    // the parent another agent's thread or a project is saved with is no thread (NO_CLAUDE_PARENT, PROJECT_PARENT)
    const project = projectOf(t)
    const sub = agent === undefined && !project ? subLaunch(t as Record<string, unknown>, all) : null
    if (sub) {
      const eff = effectiveOpts(t as Record<string, unknown>, all)
      // one that shares its parent's folder runs there (the agent folder when the parent has none), follows it when it moves, and
      // has nothing of its own to check against it: no parent folder is handed on
      out.push({
        id: t.id,
        cwd: sub.shares ? (sub.parentCwd ?? agentDir) : (ownOpts(t as Record<string, unknown>).cwd ?? agentDir),
        model: eff.model ?? 'inherit',
        effort: eff.effort ?? null,
        // a parent with no folder runs in the agent folder: a child with a folder of its own is judged against that
        parentCwd: sub.shares ? null : (sub.parentCwd ?? (sub.ownCwd && !sub.refusal ? agentDir : null)),
        name: typeof t.name === 'string' ? t.name : null,
        ...(runtime === 'sdk' ? { runtime } : {}),
        idleParkMin: opts.success ? opts.data.idle_park_min : ThreadSessionOpts.parse({}).idle_park_min,
        ...(opts.success && opts.data.memory === false ? { memory: false } : {}),
        ...(opts.success && opts.data.compact_window !== undefined ? { compactWindow: opts.data.compact_window } : {}),
        ...(opts.success && opts.data.fleet_lead === true ? { fleetLead: true as const } : {}),
        ...(eff.mcpAllow !== undefined ? { mcpAllow: eff.mcpAllow } : {}),
        ...ownPlugins(t),
        ...unreadOpts(t.session_opts, opts.success, ['compact_window']),
        sub: {
          parentId: sub.parentId,
          ownCwd: sub.ownCwd,
          ...(sub.shares ? { shares: true } : {}),
          refusal: sub.refusal,
          unreadable: sub.unreadable,
        },
      })
      continue
    }
    const o = opts.success ? opts.data : ThreadSessionOpts.parse({})
    // no list is today's launch; a session_opts that is there but not an object is the EMPTY list, never none (the Mac's rule)
    const mcpAllow = opts.success ? o.mcp_allow : []
    out.push({
      id: t.id,
      cwd: o.cwd ?? agentDir,
      model: o.model,
      effort: o.effort ?? null,
      parentCwd: null,
      name: typeof t.name === 'string' ? t.name : null,
      ...(runtime === 'sdk' ? { runtime } : {}),
      ...(agent === undefined ? {} : { agent }),
      idleParkMin: o.idle_park_min,
      // a project has switches of its own, and always its state file
      ...(project ? { project } : o.memory === false ? { memory: false } : {}),
      ...(o.compact_window !== undefined ? { compactWindow: o.compact_window } : {}),
      ...(o.fleet_lead === true ? { fleetLead: true as const } : {}),
      ...(mcpAllow !== undefined ? { mcpAllow } : {}),
      ...ownPlugins(t),
      ...unreadOpts(t.session_opts, opts.success),
    })
  }
  return out
}

/**
 * The config.threads entries that are not a thread (not an object, or no text id or kind), by position from 1: each is left out
 * and the rest is read (never "the whole config cannot be read": that would keep every session on the last config, which can be
 * wider than what the owner just wrote). The owner is told, so a typo never silently costs a session.
 */
export function droppedThreadEntries(raw: unknown): number[] {
  const c = raw as { threads?: unknown } | null
  if (!c || !Array.isArray(c.threads)) return []
  const out: number[] = []
  c.threads.forEach((t: unknown, k: number) => {
    const o = t as { id?: unknown; kind?: unknown } | null
    if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.id !== 'string' || typeof o.kind !== 'string')
      out.push(k + 1)
  })
  return out
}

/**
 * What to tell the owner about dropped entries, once per set of them (`last` is the set told last): the line for the default
 * thread, or null when there is nothing new to say (none dropped, or the same ones as before).
 */
export function droppedEntriesNotice(
  raw: unknown,
  last: string,
): { said: string; thread: string; text: string } | null {
  const dropped = droppedThreadEntries(raw)
  const said = dropped.join(',')
  if (said === last || dropped.length === 0) return null
  const thread = (raw as { default_thread?: unknown }).default_thread
  const list = dropped.map((n) => `#${n}`).join(', ')
  const text =
    dropped.length === 1
      ? `config.threads entry ${list} isn't a thread object and was ignored; if it had its own session, that session stops.`
      : `config.threads entries ${list} aren't thread objects and were ignored; if they had their own sessions, those sessions stop.`
  return { said, thread: typeof thread === 'string' ? thread : 'general', text }
}

/** The live cap (dedicated.max_live, the default without one); null when config.json cannot be read (the last good is kept). */
export function dedicatedMaxLive(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  return dedicatedSettings(raw as { dedicated?: unknown }).max_live
}

export type PlannerInputs = {
  talosHome: string
  userHome: string
  agentDir: string
  /** Main's Claude Code config folder (its CLAUDE_CONFIG_DIR), for the default mode Main starts in. */
  claudeDir: string
  /** The folder Claude Code reads `.claude.json` from (CLAUDE_CONFIG_DIR when set, else the home folder; claudeJsonHome). */
  configHome?: string
  /** Main's config folder for an environment (its CLAUDE_CONFIG_DIR, else ~/.claude): the ceiling reads Main's own env. */
  claudeDirOf?: (env: Record<string, string>) => string
  /** The claude program for this environment, or null when there is none. */
  resolveClaude: (env: Record<string, string>) => string | null
  /** Main's own launch arguments as the settings have them now: the ceiling's permission flags. */
  mainArgs: () => string[]
  /** The environment the running Main was started with (none, or null: the planner's own read of it, its baseEnv). */
  mainEnv?: () => Record<string, string> | null
  /** Claude Code's managed settings folder: managedSettingsDir() in production, a folder of the test's own in tests. */
  managedDir: string
  /** The folders besides the session's that a session can write (default: the shared temp folders); a test whose files sit in a temp folder names none. */
  writableRoots?: readonly string[]
  /** The kit's vendor folder whose sealed release supplies the hook (default: kitVendor of the supervisor's own environment). */
  kitVendor?: string
  /**
   * Every configured thread's folder (each a session may work in): the hook's release and python3 must be outside all. Null
   * until config.json has been read once: the start is refused, never fenced by fewer folders than are configured.
   */
  threadFolders: () => string[] | null
  /**
   * The developer thread fence (protocol dev.ts), read at each start: false only when the owner turned it off. Absent: on. Off, the
   * session's settings carry no Talos-home deny, so it and its sub-agents get the same access Main has; Main's own deny rules (the
   * ceiling), the guards and the deny on other sessions' settings and hooks stay.
   */
  threadFence?: () => boolean
  /**
   * The owner's "continue at the usage limit" switch (config.json auto_continue_at_limit), read at each start. Absent: the config
   * default. Written into the session's settings as Claude Code's own `autoContinueAtUsageLimit`, true or false.
   */
  autoContinue?: () => boolean
  /**
   * The opt-in OS sandbox switch (config.json `os_sandbox`), read at each start: true only when the owner turned it on. Absent: off.
   * On, each start is preflighted (guards/os-sandbox.ts) and the session's settings carry the sandbox; a start that cannot is refused.
   */
  osSandbox?: () => boolean | 'kept_on'
  /** The launch config's `env` (supervisor.json), folded into every session's environment: part of the launch spec. */
  launchEnv?: () => Record<string, string> | undefined
  /** TESTS ONLY: a hook source taken as is, past the release checks (a golden's fixed path). */
  permissionHook?: string
  /** The python3 a session's PATH names outside its folders (default: findPython3); tests pin it so a golden is host-free. */
  resolvePython?: (env: Record<string, string>, outside: readonly string[]) => string | null
  /** The supervisor's audit log (a ceiling read narrowed because Main's own settings could not be read). */
  audit?: (event: string, fields?: Record<string, string>) => void
}

/**
 * Main's ceiling, read again at every start: an owner who narrows Main narrows the next worker too. Its MCP servers are every
 * server a session in the agent folder could use (the Mac's `visibleNames`): the agent folder's .mcp.json, the owner's user
 * and local scopes and the plugins that are on, plus talos-app. Only a list reads them: with none the axis is not asked.
 */
export function mainCeiling(i: PlannerInputs, read: MainRead = mainRead(i)): MainCeiling {
  const { args, own } = read
  // Main's own config folder and .claude.json, from the environment Main runs under (the worker's are its own, in the plan)
  const mainDir = i.claudeDirOf?.(read.env) ?? i.claudeDir
  const mainConfigHome = i.claudeDirOf ? claudeJsonHome(read.env, i.userHome, mainDir) : (i.configHome ?? i.userHome)
  // the rules Main runs under: the guards' and the project's (always, even when they are not Main's: stricter), and its own
  // --settings'
  const ownDeny = own.kind === 'mode' || own.kind === 'no_mode' ? own.deny : []
  const managed = managedSettings(i.managedDir, i.agentDir)
  if (managed.unreadable > 0) i.audit?.('managed_settings_unreadable', { files: String(managed.unreadable) })
  // bypass ruled out (managed disableBypassPermissionsMode, or restricted mode): Main falls through every bypass flag, so the
  // ceiling does not count them
  const noBypass = bypassRuledOut(
    { ...i, claudeDir: mainDir },
    args,
    read.env,
    own,
    managed.bypassDisabled,
    settingSources(args, read.env),
  )
  const mode = mainMode({ ...i, claudeDir: mainDir }, own, managed.modes, settingSources(args, read.env))
  return {
    permissionArgs: noBypass ? withoutBypass(args) : args,
    // bypass ruled out: a bypass mode from settings is skipped as well, and Main runs in default
    defaultMode: noBypass && mode === 'bypassPermissions' ? 'default' : mode,
    // the tools the owner added from the app are Main's too, so a thread's list may name them
    mcpServers: [
      ...new Set([
        ...visibleMcpNames(i.agentDir, mainConfigHome, mainDir),
        ...addedMcpServers(i.talosHome).map((s) => s.name),
      ]),
    ],
    // the managed ones too: they bind Main (and its workers read them as well; here they are a ceiling Main cannot drop)
    denyRules: [...new Set([...mainDenyRules(i.agentDir, i.talosHome), ...ownDeny, ...managed.deny])],
  }
}

/** Main's arguments without the bypass flags (bypass is ruled out, so Main falls through them to its next mode). */
function withoutBypass(args: readonly string[]): string[] {
  // the last --permission-mode is the one Claude Code uses: if it is bypass, Main falls past every one of them
  const lastIsBypass = lastFlagValue(args, '--permission-mode') === 'bypassPermissions'
  const out: string[] = []
  for (let k = 0; k < args.length; k++) {
    const a = args[k] as string
    if (a === '--') {
      out.push(...args.slice(k))
      break
    }
    if (a === '--dangerously-skip-permissions' || a === '--allow-dangerously-skip-permissions') continue
    if (a === '--permission-mode=bypassPermissions' || (lastIsBypass && a.startsWith('--permission-mode='))) continue
    if (a === '--permission-mode' && (lastIsBypass || args[k + 1] === 'bypassPermissions')) {
      k++
      continue
    }
    out.push(a)
  }
  return out
}

/**
 * Main's environment when it cannot be known (an adopted Main whose process could not be read, or is no longer Main's): a
 * thread session is held to nothing guessed, so none starts (mainSettingsRefusal).
 */
export const MAIN_ENV_UNKNOWN: Record<string, string> = Object.freeze({ __TALOS_MAIN_ENV_UNKNOWN__: '1' })

/** Main's arguments and what its own --settings says, read once per start: the refusal and the ceiling see the same read. */
export type MainRead = { args: string[]; own: MainSettings; env: Record<string, string> }
/** `env` is Main's environment as a session's is built (the login shell's, the owner's env on top): its restricted switch and temp folder. */
export const mainRead = (i: PlannerInputs, env: Record<string, string> = {}): MainRead => {
  const args = i.mainArgs()
  return { args, own: mainSettings(args, i.agentDir, env), env }
}

/**
 * Why no thread session may start while Main's own --settings cannot be read (neither its mode nor its deny rules are known,
 * and nothing is guessed), or null. Asked before anything else, the live cap included: a start that is going to be refused
 * never parks another session to make room.
 */
export function mainSettingsRefusal(i: PlannerInputs, threadId: string, read: MainRead = mainRead(i)) {
  if (read.env === MAIN_ENV_UNKNOWN || read.env.__TALOS_MAIN_ENV_UNKNOWN__ === '1') {
    i.audit?.('worker_start_refused', { thread: threadId, why: 'main_env_unknown' })
    return {
      code: 'start_failed' as const,
      detail: "Main's environment can't be read, so this session can't be held to it",
      mainRestricted: "a state this supervisor can't read (an adopted Main whose environment it can't check)",
    }
  }
  // a mode that narrows Main (restricted, a config folder that is not an absolute path, and the like) reaches no thread
  // session: none starts
  const narrowed = mainNarrowedMode(read.args, read.env)
  if (narrowed) {
    i.audit?.('worker_start_refused', { thread: threadId, why: 'main_narrowed', mode: narrowed })
    return {
      code: 'start_failed' as const,
      detail: `Main runs in ${narrowed}, which a thread session cannot be held to`,
      mainRestricted: narrowed,
    }
  }
  if (read.own.kind !== 'unreadable') return null
  const what = read.own.what.slice(0, 200)
  i.audit?.('worker_start_refused', { thread: threadId, why: 'main_settings_unreadable', settings: what })
  return {
    code: 'start_failed' as const,
    detail: `Main's own --settings can't be read (${what}), so this session's limits can't be matched to Main's`,
    mainSettingsUnreadable: what,
  }
}

/**
 * The deny and ask rules of a sub-thread's parent folder (its own project settings and its repo roots'), made absolute where they
 * were written: carried into a sub-thread that keeps its own folder outside the parent's, so the parent's fence (a lead's
 * privacy rules) still holds there, with what earlier starts knew of that folder (folder-record.ts). A rule that cannot be read refuses
 * the start when no earlier one recorded it, as the folder's own do.
 */
function parentFolderRules(
  parentCwd: string,
  parentId: string | null,
  i: PlannerInputs,
): Omit<KnownFolders, 'save' | 'own'> | { refused: string; rule: boolean } {
  const parent = realOrNull(parentCwd) ?? parentCwd
  const pf = sessionSettingsFolders(parent, i.agentDir)
  if ('problem' in pf)
    return { refused: `sub-thread folder: the parent's project settings: ${pf.problem}`, rule: false }
  const known = knownFolders(i.talosHome, parentId, parent, parentCwd, pf.folders, i.audit)
  const pr = known.own
  if (pr.refused)
    return {
      refused: `the parent thread folder's permission rule cannot be carried over: ${pr.refused}; ${FIX}`,
      rule: true,
    }
  return { deny: [...pr.deny, ...known.deny], ask: [...pr.ask, ...known.ask], folders: known.folders }
}

/**
 * The two switches read once at each start, so the spec and its check agree: the developer thread fence (off only when the owner turned
 * it off; said in the audit log) and the opt-in OS sandbox (guards/os-sandbox.ts: off changes nothing; on, the start is refused unless
 * the protected files are fine, else the pieces the settings carry).
 */
function startSwitches(i: PlannerInputs, thread: string, folder: string, dry: boolean) {
  const threadFence = i.threadFence?.() !== false
  if (!threadFence && !dry) i.audit?.('worker_thread_fence_off', { thread })
  const on = i.osSandbox?.() // 'kept_on': config.json could not be read and the lock was on at the last good reading (the owner is told)
  const sb = planOsSandbox(
    on === true || on === 'kept_on',
    { talosHome: i.talosHome, userHome: i.userHome, folder, claudeDir: i.claudeDir },
    dry,
  )
  const autoContinueAtLimit = i.autoContinue?.() ?? AUTO_CONTINUE_AT_LIMIT_DEFAULT
  return 'refusal' in sb ? sb : { threadFence, osSandbox: sb.pieces, autoContinueAtLimit, unreadable: on === 'kept_on' }
}

/**
 * What one start asks of the planner (protocol WorkerPlanRequest). `dry` is the update check's plan: the same checks, launch and
 * spec hash as a real start, with nothing made, copied, removed or audited (a sub-thread's missing folder is refused, never made;
 * helpers audit nothing either) (Fable R1 on the dry plan).
 */
type PlanRequest = WorkerPlanRequest

/** Main's ceiling widened by the servers of the thread's own plugins (and only those), for one launch. The owner's tap on the
 * add-plugin card (or on the card for its list) gave this thread those plugins, servers included; they are not Main's, since they
 * are not switched on at user scope. */
function withOwnPluginServers(
  ceiling: MainCeiling,
  claudeDir: Parameters<typeof pluginServers>[0],
  folder: Parameters<typeof pluginServers>[1],
  threadPlugins: string[],
): MainCeiling {
  if (threadPlugins.length === 0) return ceiling
  const ownNames = new Set(threadPlugins.map((k) => k.split('@')[0]))
  const ownServers = [...pluginServers(claudeDir, folder, threadPlugins).keys()].filter((k) =>
    ownNames.has(k.split(':')[1]),
  )
  return ownServers.length > 0
    ? { ...ceiling, mcpServers: [...new Set([...ceiling.mcpServers, ...ownServers])] }
    : ceiling
}

/** Main's auto-memory (its folder, or off as Main has it), which every worker mirrors. Not told: auto memory is written OFF (a
 * left-out key would give a folder of its own Claude Code's default, a private second memory) and one audit line says so; a
 * folder with no MEMORY.md gets a line too. */
function workerMemory(i: PlannerInputs, read: ReturnType<typeof mainRead>, thread: string) {
  const memory = mainAutoMemory(i.claudeDirOf?.(read.env) ?? i.claudeDir, i.agentDir, i.userHome, read.args, read.env)
  if (!memory) {
    i.audit?.('worker_memory_dir_unknown', { thread })
    return { autoMemoryEnabled: false }
  }
  if ('autoMemoryDirectory' in memory && !existsSync(join(memory.autoMemoryDirectory, 'MEMORY.md')))
    i.audit?.('worker_memory_dir_empty', { thread })
  return memory
}

/**
 * An SDK session is strict and runs on its own talos-app file; with no entry to give it, the start is refused with this plain line, never
 * started beside the folder's other project servers (a headless child would start them unasked).
 */
const NO_TALOS_APP_FOR_SDK =
  'this thread has no talos-app server entry to give its session (the agent folder .mcp.json)'

/** Only an SDK plan the Mac host's gate marked may take a case-folding disk (case-folding.ts); a CLI plan never. */
const macHostOnly = (p: PlanRequest): boolean => p.sdk === true && p.macHost === true

/** The plan function WorkerManager takes: one start's launch, or why it may not start. */
export function workerPlanner(given: PlannerInputs) {
  return (p: PlanRequest): WorkerPlan => {
    const i: PlannerInputs = p.dry ? { ...given, audit: undefined } : given
    const audit = i.audit
    const refuse = (
      detail: string,
      code: 'start_failed' | 'mode_escalation_denied' = 'start_failed',
      axis?: CeilingAxis,
    ): WorkerPlan => ({
      refused: { code, detail, ...(axis ? { axis } : {}) },
    })
    // one read of Main's arguments and its own --settings for this start: the refusal and the ceiling see the same (a file
    // saved between two reads cannot leave the ceiling without its deny rules)
    // Main's environment as it was started (its restricted switch, its temp folder), else the planner's own read of it
    const read = mainRead(i, i.mainEnv?.() ?? p.baseEnv)
    const blocked = mainSettingsRefusal(i, p.thread.id, read)
    if (blocked) return { refused: blocked }
    // the worker's own environment too: one set since Main started can hold a config folder Claude Code reads differently
    const ccd = p.baseEnv.CLAUDE_CONFIG_DIR
    if (ccd && !isAbsolute(ccd))
      return {
        refused: {
          code: 'start_failed',
          detail: "the thread session's CLAUDE_CONFIG_DIR is not an absolute path",
          mainRestricted: 'a CLAUDE_CONFIG_DIR that is not an absolute path',
        },
      }
    // a sub-thread: its own folder, checked strictly inside its parent's and made when missing, before anything looks at it (one that shares its parent's folder skips this)
    let wanted = p.thread.cwd
    const parentCwd = p.thread.sub ? p.thread.parentCwd : null
    let ownOutside = false // its own folder outside the parent's (c24c01f8): the parent's rules come too (parentFolderRules)
    if (p.thread.sub?.refusal) return refuse(p.thread.sub.refusal)
    if (p.thread.sub && !p.thread.sub.shares) {
      if (!p.thread.sub.ownCwd || parentCwd === null)
        return refuse("sub-thread folder: it has none of its own inside its parent's")
      if (realOrNull(parentCwd) !== realOrNull(i.agentDir)) {
        const why = workerFolderProblem(parentCwd, i.userHome, i.talosHome, macHostOnly(p))
        if (why) return refuse(`sub-thread folder: the parent's folder: ${why}`)
      }
      const made = p.dry ? existingSubThreadFolder(wanted, parentCwd) : prepareSubThreadFolder(wanted, parentCwd)
      if ('refused' in made) return refuse(`sub-thread folder: ${made.refused}`)
      wanted = made.folder
      // read from the folder it will run in, not decided apart from it: a folder made by someone else in between cannot skip the rules
      ownOutside = !strictlyInside(made.folder, realOrNull(parentCwd) ?? parentCwd)
    }
    // the folder, checked here on its own and resolved: the path checked is the path launched, and validateSpec is handed it
    const problem = workerFolderProblem(wanted, i.userHome, i.talosHome, macHostOnly(p))
    if (problem && realOrNull(wanted) !== realOrNull(i.agentDir))
      return refuse(`the thread folder ${wanted}: ${problem}`)
    const folder = realOrNull(wanted)
    if (!folder) return refuse(`the thread folder ${wanted} does not exist`)
    const claude = i.resolveClaude(p.baseEnv)
    if (!claude) return refuse('no claude program on the login PATH')
    // the hook is how a thread session's prompts reach the phone: one that would run nothing is a start refused, never a fallback
    // the sealed kit release's hook, never the checkout's (R1-1), and never one inside a folder a session works in
    // every folder ANY session works in, not only this one's: thread B must not be able to put the python3 (or a release)
    // thread A's hook runs in B's own folder. Read again at each start, so a thread added or moved is fenced at once.
    const others = i.threadFolders()
    if (others === null)
      return refuse("the thread folders can't be read from config.json yet, so the hook can't be fenced")
    // sorted, so a reorder in config.json changes no launch (and no spec hash); a thread added is a new fence, and does (Fable R1-2)
    const fences = [folder, i.agentDir, ...[...new Set(others)].sort()]
    // what the folder's own project settings may never carry (env a shell or python obeys, commands Claude Code runs): checked
    // here, and again by the bridge at every request from the file the start records (worker/project-settings.ts)
    // every folder whose project settings the session loads: its own, and its git root when that is another (Claude Code loads both)
    const found = sessionSettingsFolders(folder, i.agentDir)
    if ('problem' in found) {
      audit?.('worker_project_settings_refused', { thread: p.thread.id, why: found.problem })
      return refuse(`the thread folder's project settings: ${found.problem}`)
    }
    const loaded = found.folders
    // a repo root the session loads settings from is fenced by rules too: one no rule can name refuses the start (Fable R1-4)
    const unnameable = loaded.find((l) => !fenceSafe(l.folder))
    if (unnameable) return refuse(`the folder ${unnameable.folder}: ${FOLDER_NOT_NAMEABLE}`)
    const isAgentFolder = folder === realOrNull(i.agentDir)
    const project = p.thread.project
    const placed = project ? projectFolderProblem(folder, i.agentDir) : null
    if (placed) return refuse(placed)
    // every folder up to the repo roots, and the roots: what a link or a skill, command or subagent there could make the session
    // read. In the agent folder the session loads them as Main does, so they refuse; elsewhere it loads none of them
    // (--setting-sources=user), so they only warn.
    const chain = folderChain(
      folder,
      loaded.map((l) => l.folder),
    )
    const filesWhy = sessionFilesProblem(chain)
    const settingsWhy = sessionSettingsProblem(loaded)
    if (isAgentFolder && (filesWhy ?? settingsWhy)) {
      const why = (filesWhy ?? settingsWhy) as string
      audit?.('worker_project_settings_refused', { thread: p.thread.id, why })
      return refuse(`the agent folder: ${why}`)
    }
    const settingsWarning = isAgentFolder ? null : (filesWhy ?? settingsWhy)
    // with the roots an earlier start found and the `.git` there no longer names: their rules hold on
    const known = knownFolders(i.talosHome, p.thread.id, folder, p.thread.cwd, loaded, audit)
    const narrowing = isAgentFolder ? { deny: [], ask: [], refused: null } : known.own
    // a deny or ask rule of the folder's that cannot be read is never dropped (that would widen what the session may do): the last
    // good rules an earlier start recorded hold, and with none recorded the start is refused
    if (narrowing.refused) {
      audit?.('worker_folder_rule_refused', { thread: p.thread.id, why: narrowing.refused })
      return refuse(`the thread folder's permission rule cannot be carried over: ${narrowing.refused}; ${FIX}`)
    }
    const parentRules =
      ownOutside && parentCwd !== null
        ? parentFolderRules(parentCwd, p.thread.sub?.parentId ?? null, i)
        : { deny: [], ask: [], folders: [] }
    if ('refused' in parentRules) {
      if (parentRules.rule) audit?.('worker_folder_rule_refused', { thread: p.thread.id, why: parentRules.refused })
      return refuse(parentRules.refused)
    }
    if (settingsWarning) audit?.('worker_project_settings_ignored', { thread: p.thread.id, why: settingsWarning })
    // a worker never loads a settings source Main does not: outside the agent folder only `user` (refused when Main leaves it
    // out); in it Main's own sources, as Main's own launch names them (none named: none passed)
    const mainSources = settingSources(read.args, read.env)
    if (!isAgentFolder && mainSources !== null && !mainSources.has('user'))
      return refuse("Main's --setting-sources leaves out user settings, which a thread session loads")
    const sources = isAgentFolder ? (mainSources === null ? null : [...mainSources].sort().join(',') || null) : 'user'
    if (isAgentFolder && mainSources !== null && mainSources.size === 0)
      return refuse("Main's --setting-sources loads no settings at all, which a thread session cannot be held to")
    const unread = limitFilesProblem(i, read)
    if (unread) {
      audit?.('worker_start_refused', { thread: p.thread.id, why: 'settings_not_plain' })
      return refuse(unread)
    }
    const hook = threadHook(i, p, fences)
    if ('problem' in hook) {
      audit?.('worker_hook_missing', { thread: p.thread.id, why: hook.problem })
      return {
        refused: {
          code: 'start_failed',
          detail: hook.problem,
          hookMissing: hook.problem,
          ...('absent' in hook && hook.absent ? { hookAbsent: true as const } : {}),
        },
      }
    }
    const stateFolder = isAgentFolder ? null : folder
    const carried = [...loaded, ...known.folders, ...parentRules.folders]
    // a project keeps its state file in its own folder (.talos-threads), never in the agent's
    const placedBy = (folders: SettingsFolder[]) =>
      stateWhere(i, p.thread.id, hook.state, stateFolder, folders, ownOutside && parentCwd, audit)
    let where = project ? { sharedOk: hookSharedState(hook.state), stateFence: folder } : placedBy(carried)
    // a root only an earlier start knew never refuses this one
    if ('refused' in where && carried.length > loaded.length) where = placedBy(loaded)
    if ('refused' in where) return refuse(where.refused)
    const { sharedOk, stateFence } = where
    const sw = startSwitches(i, p.thread.id, folder, p.dry === true)
    if ('refusal' in sw) return refuse(sw.refusal)
    // the thread's own plugin list: the installed ones are switched on in this launch (and count as on for its MCP list, which then judges their
    // servers like any plugin's), the rest are skipped and said so
    const own = threadPluginSplit(i.claudeDir, p.thread.threadPlugins)
    for (const key of own?.missing ?? []) audit?.('worker_plugin_not_installed', { thread: p.thread.id, plugin: key })
    const threadPlugins = own?.use ?? []
    const planned = threadMcp(i, p, !!sw.osSandbox, folder, isAgentFolder, others, threadPlugins)
    if ('refusal' in planned) return refuse(planned.refusal)
    const mcp = planned.mcp
    const mcpFile = mcp ? null : talosOnlyMcpConfig(i, p.thread.id, folder, p.dry === true, p.sdk === true)
    if (p.sdk && !mcp && mcpFile === null) return refuse(NO_TALOS_APP_FOR_SDK)
    const main = withOwnPluginServers(mainCeiling(i, read), i.claudeDir, folder, threadPlugins)
    const claudeDirs = [
      ...new Set([join(i.userHome, '.claude'), i.claudeDir, i.claudeDirOf?.(read.env) ?? i.claudeDir]),
    ]
    const closedFolders =
      project && !project.agentFolder
        ? closedToProject(
            i.agentDir,
            claudeDirs,
            mainAutoMemory(i.claudeDirOf?.(read.env) ?? i.claudeDir, i.agentDir, i.userHome, read.args, read.env),
          )
        : []
    const closed = closedRules(closedFolders)
    if ('unnameable' in closed) return refuse(`the folder ${closed.unnameable}: ${FOLDER_NOT_NAMEABLE}`)
    // the same folders, closed to its commands: with the extra lock on by Claude Code itself; another agent has a lock of its own
    const lock =
      closedFolders.length > 0 && !sw.osSandbox && p.thread.agent === undefined && process.platform === 'darwin'
        ? projectLock(i.talosHome, p.thread.id, closedFolders, p.baseEnv)
        : null
    const memory =
      p.thread.memory === false || project ? { autoMemoryEnabled: false } : workerMemory(i, read, p.thread.id)
    const permissionFlag = main.permissionArgs.find((a) => PERMISSION_FLAGS.test(a)) ?? null
    try {
      const knownChain = folderChain(
        folder,
        known.folders.map((l) => l.folder),
      )
      const sessionRules = sessionSettingsRules(i, read, [...fences, ...chain, ...knownChain], !sw.threadFence)
      const inputs: WorkerInputs = {
        threadFence: sw.threadFence,
        threadId: p.thread.id,
        sessionId: p.sessionId,
        resume: p.resume,
        ...(p.resumeTurn ? { resumeTurn: true } : {}),
        claudePath: claude,
        baseEnv: p.baseEnv,
        talosHome: i.talosHome,
        agentDir: i.agentDir,
        permissionHook: hook,
        memory: p.thread.memory !== false,
        project: project !== undefined,
        ...(lock ? { projectShell: lock.shell } : {}),
        stateFence,
        cwd: folder === realOrNull(i.agentDir) ? null : folder,
        parentCwd,
        model: p.thread.model,
        effort: p.thread.effort,
        compactWindow: p.thread.compactWindow,
        ...(p.thread.fleetLead ? { fleetLead: true } : {}),
        ...(threadPlugins.length > 0 ? { threadPlugins } : {}),
        nonce: p.nonce,
        permissionFlag,
        preamble: workerPreamble(
          ...([i.agentDir, p.thread.id, stateFolder, sharedOk, stateFence, p.thread.memory, project] as const),
          lock !== null,
          p.thread.agent !== undefined,
        ),
        settingSources: sources,
        // outside the agent folder the preamble and the thread's instruction files come from the worker's own file
        systemPromptFile: !isAgentFolder,
        mcpConfigPath: mcpFile,
        main,
        mcp,
        userHome: i.userHome,
        // no file-tool edit of a settings file any session loads: every fenced folder's, ~/.claude and Main's config folder
        // outside the agent folder its own deny and ask rules, copied in (they only narrow); with the thread fence off, agents, skills and the like ask by card
        settingsAsk: [...new Set([...parentRules.ask, ...narrowing.ask, ...known.ask, ...sessionRules.ask])],
        settingsDeny: [
          ...new Set([...closed.deny, ...parentRules.deny, ...narrowing.deny, ...known.deny, ...sessionRules.deny]),
        ],
        osSandbox: sw.osSandbox,
        autoContinueAtLimit: sw.autoContinueAtLimit,
        // the thread's stored Always allow rules, read now: a rule removed since the last start is not in this file
        alwaysAllow: workerAlwaysRules(i.talosHome, p.thread.id),
        ...(memory ? { autoMemory: memory } : {}),
      }
      const spec = buildWorkerSpec({ ...inputs, macHostSdk: macHostOnly(p) }) // checks the sandbox block too (validateSpec's osSandbox)
      validateSpec(spec, {
        talosHome: i.talosHome,
        parentDeny: [...parentRules.deny, ...closed.deny],
        threadFence: inputs.threadFence !== false,
        autoContinueAtLimit: sw.autoContinueAtLimit,
        allow: workerAllowRules(inputs),
        osSandbox: sw.osSandbox,
        ...(lock ? { projectShell: lock.shell } : {}),
        main,
        claudePath: claude,
        cwd: folder,
        mcp,
        settingSources: sources,
        outsideAgentFolder: !isAgentFolder,
        inAgentFolder: isAgentFolder,
        exactProjectMcp: true,
      })
      if (lock && !p.dry) {
        writeProjectLock(lock)
        const open = lockProbe.problem(lock)
        if (open) return refuse(open)
      }
      if (!p.dry) {
        prepareWorkerFolder(i, p.thread, audit, stateFolder, sharedOk, stateFence)
        if (mcp?.locked) writeLockedMcp(mcp, i.talosHome, p.thread.id)
        else if (mcp) writeWorkerMcp(mcp)
        writeFileAtomic(join(workerDir(i.talosHome, p.thread.id), 'settings.json'), spec.settingsJSON, 0o600)
      }
      // the folder the bridge checks again at every permission request (in the fenced Talos home, out of the session's reach)
      const check = { v: 1 as const, folders: loaded, sources }
      if (!p.dry) {
        known.save() // before the check is replaced: from an older Talos that is the only record there is
        writeProjectCheck(i.talosHome, p.thread.id, check)
      }
      let systemPrompt: string | null = null
      // outside the agent folder: the preamble and the thread's instruction files (Claude Code loads none of them there)
      if (!isAgentFolder) systemPrompt = threadSystemPrompt(i, p, folder, loaded, sharedOk, stateFence, lock !== null)
      const rules = isAgentFolder ? null : threadRules(i.agentDir, p.thread.id)
      const argv = [spec.program, ...spec.args]
      // servers the lock left out of the file: audited, and told once per run per set (as Main's are), with a list or without
      const left = mcp?.locked ? (mcp.leftOut ?? []) : []
      const leftNames = left.map((l) => l.name)
      let leftNote: string | undefined
      if (leftNames.length > 0 && !p.dry) {
        audit?.('mcp_left_out', { thread: p.thread.id, servers: leftNames.join(', ') })
        if (claimLeftOut(leftNames)) leftNote = mcpLeftOutLine(left)
      }
      // stored path edit rules left out while the lock is on: told once per run, as the left-out servers are
      const pathOff =
        !!sw.osSandbox &&
        !p.dry &&
        workerAlwaysRules(i.talosHome, p.thread.id).some((r) => PATH_ALLOW.test(r)) &&
        claimOnce(PATH_EDIT_OFF_LINE)
      return {
        ...workerLaunch(
          p.thread.id,
          argv,
          spec,
          sw.osSandbox
            ? {
                home: i.talosHome,
                folder,
                ...(mcp ? { mcp: { file: mcp.configPath, bytes: mcp.configJSON } } : {}),
              }
            : null,
          sw.unreadable,
        ),
        ...(leftNote || pathOff
          ? {
              lockNote: [sw.unreadable ? SWITCH_UNREADABLE_NOTE : null, leftNote, pathOff ? PATH_EDIT_OFF_LINE : null]
                .filter(Boolean)
                .join('. '),
            }
          : {}),
        settingsJSON: spec.settingsJSON,
        cwd: spec.cwd,
        ...(project ? { project: { closed: closedFolders } } : {}),
        ...(rules === null ? {} : { rules }),
        ...specHashOf(
          () => ({
            argv,
            env: spec.env,
            baseEnv: p.baseEnv,
            files: specFiles(i, {
              spec,
              check,
              systemPrompt,
              mcp,
              isAgentFolder,
              hook,
              talosOnly: inputs.mcpConfigPath,
              lock,
            }),
          }),
          p.dry,
        ),
        ...(mcp && !mcp.all && (mcp.missing.length > 0 || mcp.refused.length > 0)
          ? { mcpLeftOut: { missing: [...mcp.missing], refused: [...mcp.refused] } }
          : {}),
        ...(settingsWarning ? { settingsIgnored: settingsWarning } : {}),
      }
    } catch (e) {
      // the axis is recorded on its own; the detail is the reason as the ceiling put it (never a value from a definition)
      if (e instanceof WorkerSpecRefused && e.axis) return refuse(e.detail, 'mode_escalation_denied', e.axis)
      if (e instanceof WorkerSpecRefused)
        return refuse(`${e.code}: ${e.detail}`, e.code === 'escalation' ? 'mode_escalation_denied' : 'start_failed')
      if (e instanceof WorkerMcpWriteError) return refuse(e.message)
      return refuse((e as Error).message)
    }
  }
}

/** The files of a launch's spec (launch-spec.ts): each file the start writes, by the bytes it computed, and its other inputs. */
function specFiles(
  i: PlannerInputs,
  o: {
    spec: { settingsJSON: string }
    check: Parameters<typeof projectCheckText>[0]
    systemPrompt: string | null
    mcp: WorkerMcpPlan | null
    isAgentFolder: boolean
    hook: HookPlace
    talosOnly: string | null
    lock: ProjectLock | null
  },
): LaunchSpecInputs['files'] {
  return {
    'settings.json': o.spec.settingsJSON,
    [PROJECT_CHECK_FILE]: projectCheckText(o.check),
    [INSTRUCTIONS_ENTRY]: o.systemPrompt,
    // the agent folder's talos-app entry, which a session there loads itself (no file written for it) (Fable R1-3)
    'agent-mcp.json': !o.mcp && o.isAgentFolder ? talosMcpText(i.agentDir) : null,
    // the launch config's env, which arrives folded into the login environment and so is never in `env` (Fable R1-3)
    'launch-env': JSON.stringify(Object.entries(i.launchEnv?.() ?? {}).sort()),
    'mcp.json': o.mcp ? o.mcp.configJSON : o.talosOnly ? talosMcpText(i.agentDir) : null,
    // the permission hook's own bytes: a release that changes the hook restarts sessions for it
    'permission-hook': o.hook.hook,
    'permission-hook-helper': o.hook.helper,
    // the thread-state hook's files, staged beside it: a release that changes them restarts sessions for it too
    'thread-state-hook': o.hook.state?.[STATE_HOOK] ?? null,
    'thread-state-compaction': o.hook.state?.[STATE_FILES[1]] ?? null,
    // a release that changes what a project's commands may open restarts its session
    ...(o.lock ? { 'project-lock': `${o.lock.rules}${o.lock.script}` } : {}),
  }
}

/**
 * `{ specHash, instructionsHash }` for a launch (restart-on-update, launch-spec.ts), from the bytes it wrote, or nothing when it
 * cannot be made: it then reads as an older entry, and a hash never refuses a start. instructionsHash: the instructions file's
 * digest, the same one the spec holds (none in the agent folder, which writes none). A dry plan also gives `specWith`, the
 * spec's hash with a recorded instructions digest in its place: equal to the recorded spec hash when only the instructions changed.
 */
export function specHashOf(
  inputs: () => LaunchSpecInputs,
  dry = false,
): { specHash?: string; instructionsHash?: string; specWith?: (instructionsHash: string) => string | undefined } {
  try {
    const i = inputs()
    const text = i.files[INSTRUCTIONS_ENTRY]
    const instructions = text === null || text === undefined ? undefined : instructionsDigest(text)
    return {
      specHash: launchSpecHash(i),
      ...(instructions ? { instructionsHash: instructions } : {}),
      ...(dry
        ? {
            specWith: (was: string) =>
              SPEC_HASH_PATTERN.test(was)
                ? launchSpecHash(
                    { ...i, files: { ...i.files, [INSTRUCTIONS_ENTRY]: undefined } },
                    {
                      [INSTRUCTIONS_ENTRY]: was.slice('sha256:'.length),
                    },
                  )
                : undefined,
          }
        : {}),
    }
  } catch {
    return {}
  }
}

/** JSON with every object's keys sorted (the Mac writes with .sortedKeys). */
function sortedJSON(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(sort)
      : x && typeof x === 'object'
        ? Object.fromEntries(
            Object.keys(x as Record<string, unknown>)
              .sort()
              .map((k) => [k, sort((x as Record<string, unknown>)[k])]),
          )
        : x
  return JSON.stringify(sort(v))
}

/**
 * `--mcp-config` for a session with no MCP list in a folder outside the agent folder (the Mac's WorkerManager.talosOnlyMcp):
 * the agent folder's `talos-app` server entry, nothing else, and nothing in its env a worker must never have. Claude Code
 * reads a project .mcp.json from the session's own folder, so without this a thread folder has no talos-app server. Null in
 * the agent folder (its .mcp.json is read there) unless the plan is an SDK session's: that reads this file strictly instead, or when there is no such entry to give (the launch is as before).
 */
export function talosOnlyMcpConfig(
  i: PlannerInputs,
  id: string,
  folder: string,
  dry = false,
  sdk = false,
): string | null {
  if (!sdk && folder === realOrNull(i.agentDir)) return null
  const text = talosMcpText(i.agentDir)
  if (text === null) return null
  const path = join(workerDir(i.talosHome, id), 'mcp.json')
  // a dry plan writes nothing, but answers as the real start would: none when the file could not be written there (R1-3)
  if (dry) return writableFolder(workerDir(i.talosHome, id)) ? path : null
  try {
    ensureDir(workerDir(i.talosHome, id))
    writeFileAtomic(path, text, 0o600)
  } catch {
    return null
  }
  return path
}

/** The agent folder's `talos-app` server entry, cleaned, as a config of its own (sorted), or null when there is none. */
export function talosMcpText(agentDir: string): string | null {
  let talos: unknown
  try {
    const root = JSON.parse(readFileSync(join(agentDir, '.mcp.json'), 'utf8')) as { mcpServers?: unknown }
    const servers = root?.mcpServers
    talos = servers && typeof servers === 'object' ? (servers as Record<string, unknown>)['talos-app'] : undefined
  } catch {
    return null
  }
  if (!talos || typeof talos !== 'object' || Array.isArray(talos)) return null
  return sortedJSON({ mcpServers: { 'talos-app': cleanMcpEntry(talos as Record<string, unknown>) } })
}

/**
 * The edit-only rules every session gets on what other sessions load: the deny on the scripts the agent folder's own settings run
 * (its hooks and status line, kit/hooks and hooks: a PreToolUse hook can answer "allow", so no session may edit what one runs), and
 * on the settings files of every fenced folder, ~/.claude, Main's config folder and each .claude.json (Main's own included). With
 * the thread fence off (`fenceOff`), a config folder's agents, skills, commands, CLAUDE.md, rules, output styles, workflows and
 * routines are `ask` rules instead of denies: the owner answers on a card. Settings files, hooks, plugins and .claude.json stay denied.
 */
function sessionSettingsRules(
  i: PlannerInputs,
  read: MainRead,
  folders: readonly string[],
  fenceOff: boolean,
): { deny: string[]; ask: string[] } {
  const rules = settingsFileRules(
    [...new Set(folders)],
    [...new Set([join(i.userHome, '.claude'), i.claudeDir, i.claudeDirOf?.(read.env) ?? i.claudeDir])],
    [
      ...new Set([
        join(i.userHome, '.claude.json'),
        join(i.configHome ?? i.userHome, '.claude.json'),
        join(mainJsonHome(i, read), '.claude.json'),
        // the files Main starts with --mcp-config: the lock reads its servers from them
        ...mcpConfigFiles(read.args, i.agentDir),
        // the older name Claude Code reads when it is a non-empty file (claudeConfigFile): followed always, so denied always
        ...[join(i.userHome, '.claude'), i.claudeDir, i.claudeDirOf?.(read.env) ?? i.claudeDir].map((d) =>
          join(d, '.config.json'),
        ),
      ]),
    ],
    { fenceOff, home: i.userHome },
  )
  return { deny: [...agentScriptDenyRules(i.agentDir), ...rules.deny], ask: rules.ask }
}

/** Why a file the ceiling and the session's rules are read from cannot be read as one (settings-files.ts), or null. */
function limitFilesProblem(i: PlannerInputs, read: MainRead): string | null {
  const mainDir = i.claudeDirOf?.(read.env) ?? i.claudeDir
  const dirs = [join(i.userHome, '.claude'), i.claudeDir, mainDir, join(i.agentDir, '.claude')]
  return settingsFilesProblem(
    dirs.flatMap((d) => [join(d, 'settings.json'), join(d, 'settings.local.json')]),
    [
      ...globalConfigFiles(i.configHome ?? i.userHome, i.claudeDir),
      ...globalConfigFiles(mainJsonHome(i, read), mainDir),
    ],
  )
}

function mainJsonHome(i: PlannerInputs, read: MainRead): string {
  const mainDir = i.claudeDirOf?.(read.env) ?? i.claudeDir
  return i.claudeDirOf ? claudeJsonHome(read.env, i.userHome, mainDir) : (i.configHome ?? i.userHome)
}
