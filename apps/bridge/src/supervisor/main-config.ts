import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { AgentConfigT, MainLaunchConfig } from '@talos-app/protocol'
import { desktopJsonPath, macAppHome } from '../app-managed.ts'
import { readJsonFile } from '../fsutil.ts'
import { fleetLeadThread } from '../peer/fleet.ts'
import { readSdkDefault, sdkDesktopPath } from '../sdk-thread/default-runtime.ts'
import { superviseHost } from './host-platform.ts'
import { isSessionId } from './launch-approval.ts'
import { modeOf } from './worker-policy.ts'

type RuntimeRead = { runtime: 'cli' | 'sdk'; explicit: boolean } | { error: string }

/**
 * The Talos home the Mac app runs (TalosHomeChange.home in the app): desktop.json's `env.TALOS_APP_HOME`, else ~/.config/talos/app. The
 * app's own process environment is not visible here; a home set only there reads as not the app's (the Linux rule then applies).
 */
export { macAppHome }

/**
 * Does this supervisor take the Mac's behaviour (the app runs Main's pane, the app's signal files and lock count, no tmux needed)? Only
 * on a Mac and only for the app's own home: a second Talos home on the same Mac behaves as on Linux.
 */
export function isMacAppHome(home: string, userHome: string, platform: string = superviseHost.platform): boolean {
  return platform === 'darwin' && resolve(home) === macAppHome(userHome)
}

/**
 * Main's runtime. Linux: `main.runtime` of supervisor.json. A Mac: `main.runtime` of the app's desktop.json (the file the app's Supervisor
 * reads the same way, MainRuntimeChoice.swift), never supervisor.json. Either way a value that is not cli or sdk is an error, and unset
 * means the owner's `sdk_default` (readSdkDefault) says.
 */
function mainRuntime(
  main: unknown,
  bridgeHome: string,
  macDesktop: string | undefined,
  path: string,
  desktop: string | undefined,
): RuntimeRead {
  // desktop.json speaks only for the app's own home: a second install on the Mac (a fleet home) keeps its supervisor.json, as on Linux
  let where = main
  let from = path
  if (macDesktop) {
    from = macDesktop
    const file = readJsonFile<{ main?: unknown }>(from)
    where = file !== null && typeof file === 'object' && !Array.isArray(file) ? file.main : undefined
    // a desktop.json that is there and is not an object has no say; the field named is the one the owner can fix
  }
  const bad = { error: `${from}: "main.runtime" must be cli or sdk` }
  if (where !== undefined && (!where || typeof where !== 'object' || Array.isArray(where))) return bad
  const runtime = (where as { runtime?: unknown } | undefined)?.runtime
  if (runtime !== undefined) return runtime === 'cli' || runtime === 'sdk' ? { runtime, explicit: true } : bad
  return {
    runtime: readSdkDefault(desktop ? undefined : readJsonFile(join(bridgeHome, 'config.json')), desktop)
      ? 'sdk'
      : 'cli',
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
  // `sdk_default` and the permission-mode carry-over. A caller that passes a path (a test seam) is believed over isMacAppHome.
  desktop = isMacAppHome(home, userHome)
    ? sdkDesktopPath(home, userHome, superviseHost.platform as NodeJS.Platform)
    : undefined,
  warn: (message: string) => void = (m) => console.error(`[supervisor] ${m}`),
): MainLaunchConfig | { error: string } {
  const path = join(home, 'supervisor.json')
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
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
    // the token is the tray's, read from its own file by the launch (oauth-token.ts): never named here
    for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'TALOS_APP_OAUTH_TOKEN_FILE'])
      if (k in (o.env as Record<string, unknown>))
        return {
          error: `${path}: "env" may not set ${k} (the token comes from the tray's sign-in, ${'$'}TALOS_APP_HOME/claude-oauth-token)`,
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
  // `conversation_seen` (the Mac's name, written here too); `had_turn` is what this supervisor wrote before, still read
  for (const f of ['conversation_seen', 'had_turn'] as const)
    if (session[f] !== undefined && typeof session[f] !== 'boolean') return bad(`session.${f}`, 'true or false')
  const agentDir = o.agent_dir as string | undefined
  if (!agentDir) return { error: `${path} has no "agent_dir"` }
  const tilde = (p: string) => (p === '~' ? userHome : p.startsWith('~/') ? join(userHome, p.slice(2)) : p)
  // a relative folder would mean "wherever the supervisor happened to start"
  if (!isAbsolute(tilde(agentDir))) return bad('agent_dir', 'an absolute path (or one starting with ~/)')
  const bridgeHome = resolve(tilde(agentDir), (o.env as Record<string, string> | undefined)?.TALOS_APP_HOME ?? home)
  const macDesktop = isMacAppHome(home, userHome) ? desktopJsonPath(userHome) : undefined
  const read = mainRuntime(o.main, bridgeHome, macDesktop, path, desktop)
  if ('error' in read) return read
  const { runtime, explicit } = read
  const config = runtime === 'sdk' ? readJsonFile<AgentConfigT>(join(bridgeHome, 'config.json')) : undefined
  const marked = Array.isArray(config?.threads) && config.threads.some((t) => t?.session_opts?.fleet_lead === true)
  // Linux: `workers: false` leaves no thread to lead. A Mac has no such switch (the app's MainRuntimeChoice knows none), so only config.json says
  // the app's home on a Mac has no workers switch (MainRuntimeChoice.swift); a second home keeps the Linux rule
  const noWorkers = !macDesktop && o.workers === false
  const fleetMain = marked && (noWorkers || !fleetLeadThread(config))
  const args = (o.args as string[] | undefined) ?? ['--dangerously-load-development-channels', 'server:talos-app']
  // The Mac owns its launch settings in desktop.json. An independent supervisor with its own
  // launch arguments or agent folder keeps that choice. Only the explicit permission mode crosses over.
  if (runtime === 'sdk' && !fleetMain && desktop && existsSync(desktop) && o.args === undefined) {
    const mac = readJsonFile<{ agent_dir?: unknown; args?: unknown }>(desktop)
    // A Mac file we cannot read must not stop Main: carry no mode and say why.
    if (!mac) warn(`${desktop} is unreadable; starting Main with no permission mode from it`)
    else if (
      typeof mac.agent_dir === 'string' &&
      isAbsolute(tilde(mac.agent_dir)) &&
      resolve(tilde(mac.agent_dir)) === resolve(tilde(agentDir)) &&
      mac.args !== undefined
    ) {
      if (!isStrs(mac.args))
        warn(`${desktop}: "args" must be a list of strings; starting Main with no permission mode from it`)
      else {
        const picked = modeOf(mac.args as string[], null).name
        if (picked)
          args.unshift(
            picked === 'bypassPermissions' ? '--dangerously-skip-permissions' : `--permission-mode=${picked}`,
          )
      }
    }
  }
  return {
    runtime: fleetMain ? 'cli' : runtime,
    ...(fleetMain && explicit && runtime === 'sdk' ? { sdkRefusedForFleetLead: true } : {}),
    agentDir: resolve(tilde(agentDir)),
    claudePath: tilde((o.claude_path as string | undefined) ?? 'auto'),
    args,
    env: { ...((o.env as Record<string, string> | undefined) ?? {}) },
    host: 'tmux',
    autoRestart: (o.auto_restart as boolean | undefined) ?? true,
    autoConfirmRestart: (o.auto_confirm_restart as boolean | undefined) ?? true,
    startOnLaunch: (o.start_on_launch as boolean | undefined) ?? true,
    workers: o.workers !== false,
    session: appSession(macDesktop) ?? {
      id: (session.id as string | null | undefined) ?? null,
      previousIds: (session.previous_ids as string[] | undefined) ?? [],
      conversationSeen: session.conversation_seen === true || session.had_turn === true,
    },
  }
}

/**
 * Main's session on the Mac app's own home: the app keeps it in desktop.json (DesktopConfig.Session), and supervisor.json can be stale.
 * Used only when desktop.json has a valid session id; anything else falls back to supervisor.json. The app's `conversation_seen` is the
 * id whose conversation file it has seen (a string, not a flag), so this session has had a turn exactly when it names this id.
 */
function appSession(macDesktop: string | undefined): MainLaunchConfig['session'] | undefined {
  if (!macDesktop) return undefined
  const file = readJsonFile<{ session?: unknown }>(macDesktop)
  const s = file !== null && typeof file === 'object' && !Array.isArray(file) ? file.session : undefined
  if (s === null || typeof s !== 'object' || Array.isArray(s)) return undefined
  const { id, previous_ids, conversation_seen } = s as Record<string, unknown>
  if (!isSessionId(id)) return undefined
  return {
    id,
    previousIds: Array.isArray(previous_ids) ? previous_ids.filter(isSessionId) : [],
    conversationSeen: conversation_seen === id,
  }
}
