import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import {
  type AgentConfigT,
  DESKTOP_SESSION_HANDOFF_FILE,
  DesktopSessionHandoff,
  DOCUMENTED_EFFORTS,
  type MainLaunchConfig,
  ModelValue,
} from '@talos-app/protocol'
import { desktopJsonPath, readDesktopSettings } from '../app-managed.ts'
import { readJsonFile, readJsonKept } from '../fsutil.ts'
import { mainNeedsFleetPane } from '../peer/fleet-lead.ts'
import { readSdkDefault } from '../sdk-thread/default-runtime.ts'
import { remoteFlag } from '../sdk-thread/remote-control.ts'
import { withFlagValue } from './flag-value.ts'
import { carriedModeFlags, isMacAppHome, sameAgentDir } from './mac-main.ts'
import { isSessionId } from './session-id.ts'
import { lastFlagValue } from './worker-policy.ts'

/** The arguments with the phone's saved model and effort put on them (`default` and `auto` leave the flag out). */
// Said once per run for each override: the config is read on every tick.
const saidOverride = new Set<string>()

function phoneFlags(args: string[], phone: Record<string, unknown>, warn: (message: string) => void): string[] {
  let out = args
  const note = (flag: '--model' | '--effort', saved: string) => {
    const own = lastFlagValue(args, flag)
    if (own === undefined || own === (saved === 'default' || saved === 'auto' ? undefined : saved)) return
    const key = `${flag}|${own}|${saved}`
    if (saidOverride.has(key)) return
    saidOverride.add(key)
    warn(
      `main_flags (set from the phone) overrides ${flag} ${own} in "args" with ${saved}; edit or remove main_flags in supervisor.json to use your own`,
    )
  }
  const model = phone.model
  if (typeof model === 'string' && ModelValue.safeParse(model).success) {
    note('--model', model)
    out = withFlagValue(out, '--model', model === 'default' ? null : model)
  }
  const effort = phone.effort
  if (typeof effort === 'string' && (effort === 'auto' || (DOCUMENTED_EFFORTS as readonly string[]).includes(effort))) {
    note('--effort', effort)
    out = withFlagValue(out, '--effort', effort === 'auto' ? null : effort)
  }
  return out
}

/** config.json as it stands (never changed here), or undefined when it cannot be read. */
const configIn = (home: string): unknown => {
  try {
    return readJsonKept(join(home, 'config.json'))
  } catch {
    return undefined
  }
}

type RuntimeRead = { runtime: 'cli' | 'sdk'; explicit: boolean } | { error: string }

/**
 * Main's runtime. Linux: `main.runtime` of supervisor.json. A Mac: `main.runtime` of the app's desktop.json (the file the app's Supervisor
 * also reads). An invalid Mac setting is ignored. An invalid supervisor.json setting is reported to its caller.
 */
function mainRuntime(where: unknown, from: string, sdkDefault: () => boolean): RuntimeRead {
  const bad = { error: `${from}: "main.runtime" must be cli or sdk` }
  if (where !== undefined && (!where || typeof where !== 'object' || Array.isArray(where))) return bad
  const runtime = (where as { runtime?: unknown } | undefined)?.runtime
  if (runtime !== undefined) return runtime === 'cli' || runtime === 'sdk' ? { runtime, explicit: true } : bad
  return {
    runtime: sdkDefault() ? 'sdk' : 'cli',
    explicit: false,
  }
}
/**
 * supervisor.json as the owner writes it; everything but `agent_dir` has a default. A field of the wrong type is an error,
 * never quietly the default (settings that cannot be read start nothing). Unknown fields are ignored.
 */
export function readSupervisorConfig(
  home: string,
  userHome: string,
  // The Mac's desktop.json speaks only for the app's own home (isMacAppHome), so that is the only home it defaults for: it feeds
  // `sdk_default`, `auto_restart` and the permission-mode carry-over. A caller that passes a path (a test seam) is believed over isMacAppHome.
  desktop?: string,
  warn: (message: string) => void = (m) => console.error(`[supervisor] ${m}`),
): MainLaunchConfig | { error: string } {
  const path = join(home, 'supervisor.json')
  let raw: unknown
  try {
    raw = readJsonKept(path)
  } catch {
    return { error: existsSync(path) ? `${path} is not valid JSON` : `no ${path} (it needs at least "agent_dir")` }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${path} is not a JSON object` }
  const o = raw as Record<string, unknown>
  const bad = (field: string, want: string) => ({ error: `${path}: "${field}" must be ${want}` })
  const isStrs = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string')
  for (const f of ['agent_dir', 'claude_path'] as const)
    if (o[f] !== undefined && typeof o[f] !== 'string') return bad(f, 'a string')
  for (const f of ['auto_restart', 'auto_confirm_restart', 'start_on_launch', 'workers'] as const)
    if (o[f] !== undefined && typeof o[f] !== 'boolean') return bad(f, 'true or false')
  if (o.args !== undefined && !isStrs(o.args)) return bad('args', 'a list of strings')
  if (o.env !== undefined) {
    if (o.env === null || typeof o.env !== 'object' || Array.isArray(o.env)) return bad('env', 'an object of strings')
    if (!Object.values(o.env as Record<string, unknown>).every((v) => typeof v === 'string'))
      return bad('env', 'an object of strings')
    // a sign-in token is never named here: the launch drops these variables (launch-env.ts dropTokenEnv)
    for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'TALOS_APP_OAUTH_TOKEN_FILE'])
      if (k in (o.env as Record<string, unknown>))
        return {
          error: `${path}: "env" may not set ${k} (a sign-in token is never taken from the settings: sign in to Claude Code instead)`,
        }
  }
  const session = (o.session ?? {}) as Record<string, unknown>
  if (typeof session !== 'object' || Array.isArray(session)) return bad('session', 'an object')
  // a session id goes into Claude Code's argv: only ever a UUID, never something that could read as a flag (Fable R3-4)
  if (session.id !== undefined && session.id !== null && !isSessionId(session.id))
    return bad('session.id', "a session's id (a lowercase UUID)")
  if (
    session.previous_ids !== undefined &&
    !(isStrs(session.previous_ids) && (session.previous_ids as string[]).every(isSessionId))
  )
    return bad('session.previous_ids', 'a list of session ids (lowercase UUIDs)')
  if (session.conversation_seen !== undefined && typeof session.conversation_seen !== 'boolean')
    return bad('session.conversation_seen', 'true or false')
  const agentDir = o.agent_dir as string | undefined
  if (!agentDir) return { error: `${path} has no "agent_dir"` }
  const tilde = (p: string) => (p === '~' ? userHome : p.startsWith('~/') ? join(userHome, p.slice(2)) : p)
  // a relative folder would mean "wherever the supervisor happened to start"
  if (!isAbsolute(tilde(agentDir))) return bad('agent_dir', 'an absolute path (or one starting with ~/)')
  const bridgeHome = resolve(tilde(agentDir), (o.env as Record<string, string> | undefined)?.TALOS_APP_HOME ?? home)
  const macDesktop = isMacAppHome(home, userHome) ? desktopJsonPath(userHome) : undefined
  desktop ??= macDesktop
  const mac = desktop ? readDesktopSettings(desktop, warn) : undefined
  const app = macDesktop === desktop ? mac : macDesktop ? readDesktopSettings(macDesktop, warn) : undefined
  const read = mainRuntime(macDesktop ? app : o.main, path, () =>
    desktop ? mac?.sdkDefault === true : readSdkDefault(configIn(bridgeHome)),
  )
  if ('error' in read) return read
  const { runtime, explicit } = read
  const config = runtime === 'sdk' ? (configIn(bridgeHome) as AgentConfigT | undefined) : undefined
  // Linux: `workers: false` leaves no thread to lead. A Mac has no such switch (the app's MainRuntimeChoice knows none), so only config.json says
  // the app's home on a Mac has no workers switch (MainRuntimeChoice.swift); a second home keeps the Linux rule
  const noWorkers = !macDesktop && o.workers === false
  const needsPane = mainNeedsFleetPane(config, noWorkers)
  const args = (o.args as string[] | undefined)?.slice() ?? [
    '--dangerously-load-development-channels',
    'server:talos-app',
  ]
  // The Mac owns its launch settings in desktop.json. An independent supervisor with its own
  // launch arguments or agent folder keeps that choice. Only the explicit permission mode and Remote Control cross over.
  if (
    runtime === 'sdk' &&
    !needsPane &&
    o.args === undefined &&
    mac?.args &&
    sameAgentDir(mac.agentDir, agentDir, userHome)
  )
    args.unshift(...carriedModeFlags(mac.args), ...remoteFlag(mac.args))
  // what the owner set from the phone (`/model x`, `/effort x`) rides on top of the arguments, after the carry-over above; a stored
  // value that does not pass the same checks the phone's command does is ignored
  const phone =
    o.main_flags && typeof o.main_flags === 'object' && !Array.isArray(o.main_flags)
      ? (o.main_flags as Record<string, unknown>)
      : {}
  const finalArgs = phoneFlags(args, phone, warn)
  return {
    runtime: needsPane ? 'cli' : runtime,
    ...(needsPane && explicit && runtime === 'sdk' ? { sdkRefusedForFleetLead: true } : {}),
    agentDir: resolve(tilde(agentDir)),
    claudePath: tilde((o.claude_path as string | undefined) ?? 'auto'),
    args: finalArgs,
    env: { ...((o.env as Record<string, string> | undefined) ?? {}) },
    host: 'tmux',
    // the owner's switch in the app; supervisor.json speaks where no app does
    autoRestart: mac?.autoRestart ?? (o.auto_restart as boolean | undefined) ?? true,
    autoConfirmRestart: (o.auto_confirm_restart as boolean | undefined) ?? true,
    startOnLaunch: (o.start_on_launch as boolean | undefined) ?? true,
    workers: o.workers !== false,
    session: (macDesktop && app?.session ? pendingSession(home, app.session) : app?.session) ?? {
      id: (session.id as string | null | undefined) ?? null,
      previousIds: (session.previous_ids as string[] | undefined)?.slice() ?? [],
      conversationSeen: session.conversation_seen === true,
    },
  }
}

/**
 * The session the app will hold once it applies the handoff the bridge left in the Talos home: that handoff while it still replaces the
 * desktop record's session (or the record has none), else the desktop record itself, which is then the app's own word.
 */
function pendingSession<S extends { id: string | null }>(home: string, desktopSession: S) {
  const pending = DesktopSessionHandoff.safeParse(readJsonFile(join(home, DESKTOP_SESSION_HANDOFF_FILE)))
  if (!pending.success) return desktopSession
  const p = pending.data
  if (desktopSession.id && p.id !== desktopSession.id && !p.previous_ids.includes(desktopSession.id))
    return desktopSession
  if (desktopSession.id === p.id && p.conversation_seen !== p.id) return desktopSession
  return { id: p.id, previousIds: p.previous_ids, conversationSeen: p.conversation_seen === p.id }
}
