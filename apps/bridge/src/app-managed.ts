// Is the Talos Mac app RUNNING the agent in this folder right now? The app writes its folder as `agent_dir` in
// ~/Library/Application Support/Talos/desktop.json (an absolute path, or one that starts with ~), and its supervisor holds an exclusive
// flock on `<desktop.json>.agent.lock` (Supervisor.swift `lockPath`: configPath + ".<name>.lock", name "agent") for as long as it runs the
// agent there. A second `talos-app start` (or start-talos.sh) would take over the shared bridge.pid and stop the app's bridge, so start
// refuses, but only while that lock is held: with the app quit, deleted or never started, the desktop.json that is left behind says
// nothing. `--even-with-app` (or TALOS_EVEN_WITH_APP=1 for start-talos.sh) starts anyway. On Linux there is no app and no such file.
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { readJsonKept } from './fsutil.ts'
import { isSessionId } from './supervisor/session-id.ts'

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

export const desktopJsonPath = (userHome: string) =>
  join(userHome, 'Library', 'Application Support', 'Talos', 'desktop.json')
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const folder = (v: unknown): v is string =>
  typeof v === 'string' && !v.includes('\0') && (isAbsolute(v) || v === '~' || v.startsWith('~/'))
const bool = (v: unknown) => typeof v === 'boolean'

/** Read only the settings used by the bridge. A bad setting costs just that setting. */
export function readDesktopSettings(path: string, warn?: (message: string, key?: string) => void) {
  let raw: unknown
  try {
    raw = readJsonKept(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
  }
  if (!object(raw)) {
    warn?.('desktop.json cannot be read. The bridge will use its usual settings.')
    return undefined
  }
  function field<T>(key: string, value: unknown, accepts: (v: unknown) => v is T, want: string) {
    if (accepts(value)) return value
    if (value !== undefined) warn?.(`The bridge skipped "${key}" in desktop.json. Use ${want}.`, key)
    return undefined
  }
  const env = field('env', raw.env, object, 'a group of named settings')
  const main = field('main', raw.main, object, 'a group of settings for Main')
  const session = field('session', raw.session, object, 'a group of conversation settings')
  const previous = field('session.previous_ids', session?.previous_ids, Array.isArray, 'a list of conversation IDs')
  const previousIds = previous?.filter(isSessionId) ?? []
  if (previous && previous.length !== previousIds.length)
    warn?.(
      'The bridge skipped invalid conversation IDs in "session.previous_ids" in desktop.json.',
      'session.previous_ids',
    )
  if (previousIds.length > 5)
    warn?.(
      'The bridge uses only the last five conversation IDs in "session.previous_ids" in desktop.json.',
      'session.previous_ids',
    )
  const id = field('session.id', session?.id ?? undefined, isSessionId, 'a lowercase conversation ID')
  const seen = field(
    'session.conversation_seen',
    session?.conversation_seen ?? undefined,
    isSessionId,
    'a lowercase conversation ID',
  )
  const wantFolder = 'a folder path starting with / or ~/'
  return {
    appHome: field(
      'env.TALOS_APP_HOME',
      env?.TALOS_APP_HOME === '' ? undefined : env?.TALOS_APP_HOME,
      folder,
      wantFolder,
    ),
    agentDir: field('agent_dir', raw.agent_dir, folder, wantFolder),
    args: field(
      'args',
      raw.args,
      (v): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string'),
      'a list of text values',
    )?.slice(),
    runtime: field('main.runtime', main?.runtime, (v): v is 'cli' | 'sdk' => v === 'cli' || v === 'sdk', 'cli or sdk'),
    ...(main?.sdk_recovery === true ? { sdkRecovery: true } : {}),
    sdkDefault: field('sdk_default', raw.sdk_default, bool, 'true or false'),
    // which agent answers in a thread (other-agents/agents.ts); null: it is there and is no such list
    ...(raw.thread_agents === undefined ? {} : { threadAgents: object(raw.thread_agents) ? raw.thread_agents : null }),
    ...(raw.keep_awake_on_ac === undefined ? {} : { keepAwake: raw.keep_awake_on_ac === true }),
    autoRestart: field('auto_restart', raw.auto_restart, bool, 'true or false'),
    autoUpdate: field('auto_update', raw.auto_update, bool, 'true or false'),
    unstickMain: field('unstick_main', raw.unstick_main, bool, 'true or false'),
    // the switch "Protect Talos's own settings" (guards/own-check.ts); absent on a Mac from before it
    ownCheck: field('own_check', raw.own_check, bool, 'true or false'),
    ...(typeof raw.update_feed_url === 'string' && raw.update_feed_url.trim() ? { ownUpdateFeed: true } : {}),
    session: id ? { id, previousIds: previousIds.slice(-5), conversationSeen: seen === id } : undefined,
  }
}

/** The four switches as they are now, for a settings card; a key the file lacks has the app's own default (DesktopConfig, SdkDefault). */
export function desktopSwitches(path: string) {
  const settings = readDesktopSettings(path)
  if (!settings) return undefined
  return {
    auto_update: settings.autoUpdate ?? false,
    sdk_default: settings.sdkDefault ?? false,
    unstick_main: settings.unstickMain ?? true,
    keep_awake_on_ac: settings.keepAwake ?? false,
  }
}

/** The bridge home the Mac app runs: desktop.json's `env.TALOS_APP_HOME`, else ~/.config/talos/app. */
export function macAppHome(userHome: string): string {
  const raw = readDesktopSettings(desktopJsonPath(userHome))?.appHome ?? join(userHome, '.config', 'talos', 'app')
  return resolve(raw === '~' ? userHome : raw.startsWith('~/') ? join(userHome, raw.slice(2)) : raw)
}
/** The app's lock for the main agent: `<desktop.json>.agent.lock`. */
export const agentLockPath = (userHome: string) => `${desktopJsonPath(userHome)}.agent.lock`

/** The folder the app manages, as the app wrote it, or undefined (no app, no file, unreadable, no agent_dir). */
export function appManagedDir(userHome: string): string | undefined {
  const d = readDesktopSettings(desktopJsonPath(userHome))?.agentDir
  return d?.startsWith('~/') || d === '~' ? join(userHome, d.slice(1)) : d
}

type Flock = (fd: number, op: number) => number
let flockFn: Flock | null | undefined
/** libc's flock through bun:ffi (macOS and Linux), or null when it cannot be loaded. */
export async function loadFlock(): Promise<Flock | null> {
  if (flockFn !== undefined) return flockFn
  try {
    const { dlopen, FFIType } = await import('bun:ffi')
    const lib = dlopen(process.platform === 'darwin' ? 'libc.dylib' : 'libc.so.6', {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    })
    flockFn = (fd, op) => lib.symbols.flock(fd, op) as number
  } catch {
    flockFn = null
  }
  return flockFn
}

/**
 * Whether another process holds the lock file now: true (held), false (free, or no lock file), or undefined (cannot tell). A shared,
 * non-blocking flock is tried and dropped at once; the app's exclusive hold is what makes it fail.
 */
export async function lockHeld(lockPath: string): Promise<boolean | undefined> {
  if (!existsSync(lockPath)) return false
  const flock = await loadFlock()
  if (!flock) return undefined
  const { openSync, closeSync, constants } = await import('node:fs')
  let fd: number
  try {
    fd = openSync(lockPath, constants.O_RDONLY)
  } catch {
    return undefined
  }
  try {
    const LOCK_SH = 1
    const LOCK_NB = 4
    const LOCK_UN = 8
    if (flock(fd, LOCK_SH | LOCK_NB) === 0) {
      flock(fd, LOCK_UN)
      return false
    }
    return true
  } finally {
    closeSync(fd)
  }
}

/**
 * The plain line start refuses with when the app is running `dir` (desktop.json names it and the app's lock is held, or cannot be
 * tested), else undefined.
 */
export async function appManagedMessage(dir: string, userHome: string): Promise<string | undefined> {
  const managed = appManagedDir(userHome)
  if (!managed || real(managed) !== real(dir)) return undefined
  if ((await lockHeld(agentLockPath(userHome))) === false) return undefined
  return `The Talos app is running the agent in ${dir}. Stop it from the app's menu first (starting it here would stop the app's agent), or start anyway with --even-with-app.`
}
