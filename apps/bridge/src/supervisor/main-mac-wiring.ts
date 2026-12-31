// A Mac: what the supervisor hands MainRuntime for the app's side (cli.ts builds it). The app's facts for Main's SDK start (login
// environment, seal, the folder's sandbox profile: the files a thread's start reads), and whether the app's pane is gone.
import { readFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { desktopJsonPath, readDesktopSettings } from '../app-managed.ts'
import { appAwayNotice, ownerQuitHolds } from './app-away-notice.ts'
import { appPaneGone, appPaneSignals } from './app-pane-main.ts'
import { buildMainEnv, dropTokenEnv } from './launch-env.ts'
import { readSupervisorConfig } from './main-config.ts'
import { macMainHost } from './main-mac-host.ts'
import type { MainEvent } from './notices.ts'
import { runTool } from './proc.ts'
import type { AgentEntry } from './takeover.ts'

const APP_EXE = '/Contents/MacOS/Talos'

/**
 * Is THIS install's Talos app in a `ps -axo pid=,uid=,comm=` listing? Only this user's processes count (another macOS user's Talos
 * is not ours). When the app has recorded its path (status.json `app_path`) only that exact app counts, since a second install can
 * run under the same user; with none recorded, any Talos.app of this user counts.
 */
export function ourAppOpen(psOut: string, uid: number, recordedApp: string | undefined): boolean {
  return appProcess(psOut, uid, recordedApp) !== undefined
}

export function appProcess(psOut: string, uid: number, recordedApp?: string) {
  for (const line of psOut.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line)
    if (!m || Number(m[2]) !== uid) continue
    const comm = m[3] ?? ''
    if (!comm.endsWith(`/Talos.app${APP_EXE}`)) continue
    const app = comm.slice(0, -APP_EXE.length)
    if (recordedApp === undefined || app === recordedApp) return { pid: Number(m[1]), app }
  }
  return undefined
}

/** The app path this install's status.json records (absolute, ending .app), or undefined when none is readable. */
export function recordedAppPath(statusPath: string): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(statusPath, 'utf8')) as { app_path?: unknown } | null)?.app_path
    return typeof v === 'string' && isAbsolute(v) && v.endsWith('.app') ? v.replace(/\/+$/, '') : undefined
  } catch {
    return undefined
  }
}

export function macMainWiring(
  home: string,
  userHome: string,
  audit: (event: string, fields?: Record<string, string>) => void,
  /** The takeover check's `claude agents --json` with Main's environment. */
  listAgents: (mainEnv: Record<string, string>) => Promise<AgentEntry[] | null>,
  /** Tells the owner (notices.ts): the line for an absent app goes through it. */
  tell: (e: MainEvent) => void = () => {},
  /** The seams the tests replace: the Talos process look, the quit marker's text, the boot time (wall ms) and the clock (s). */
  seams: {
    appRunning?: () => Promise<boolean | undefined>
    quitMarker?: () => string | null
    bootMs?: () => number
    now?: () => number
  } = {},
) {
  const bridgeHome = () => {
    const c = readSupervisorConfig(home, userHome)
    return 'error' in c ? home : resolve(c.agentDir, c.env.TALOS_APP_HOME ?? home)
  }
  const macSdk = macMainHost({ home, audit })
  macSdk.recovery = () => readDesktopSettings(desktopJsonPath(userHome))?.sdkRecovery === true
  /** The fallback for an app that says nothing: a claude process for Main's session id, by the takeover check's agent list. */
  const mainClaudeUp = async () => {
    const c = readSupervisorConfig(home, userHome)
    if ('error' in c) return undefined
    const id = c.session.id?.toLowerCase()
    if (!id) return false
    const list = await listAgents(
      buildMainEnv(dropTokenEnv({ ...(macSdk.loginEnv() ?? {}), TALOS_APP_HOME: home }), c.env),
    )
    return list === null ? undefined : list.some((e) => e.sessionId === id && e.pid !== null)
  }
  // the app process itself (the lock is not it: an app settled on the SDK never takes the agent lock)
  const appRunning =
    seams.appRunning ??
    (async () => {
      const r = await runTool(['/bin/ps', '-axo', 'pid=,uid=,comm='], {}, 5_000)
      return r.ok
        ? ourAppOpen(r.out, process.getuid?.() ?? -1, recordedAppPath(join(bridgeHome(), 'status.json')))
        : undefined
    })
  const ownerQuit = () => {
    let text: string | null = null
    try {
      text = (seams.quitMarker ?? (() => readFileSync(join(home, 'run', 'app-quit'), 'utf8')))()
    } catch (e) {
      text = (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : '?'
    }
    return ownerQuitHolds(text, (seams.bootMs ?? (() => Date.now() - uptime() * 1000))())
  }
  const appAway = appAwayNotice({
    say: (text) => tell({ kind: 'sdk_line', text }),
    appRunning,
    ownerQuit,
    now: seams.now ?? (() => performance.now() / 1000),
    audit,
  })
  return {
    macSdk,
    appAway,
    /** The app's `fallback: 1` heartbeat is trusted only while the app runs and no deliberate quit of this boot stands (it never withdraws the word). Unknown: not trusted, so the owner is told. */
    appSpeaks: async () => !ownerQuit() && (await appRunning()) === true,
    /** The app's process runs, or that cannot be told (MainRuntime then leaves Main to it). */
    appHere: async () => (await appRunning()) !== false,
    /** The app's login environment (empty when it has written none: the start holds before it is used). */
    login: () => macSdk.loginEnv() ?? {},
    otherBridge: (ours: (pid: number) => boolean) => appPaneSignals(userHome, bridgeHome, { ours }).bridgeAlive(),
    paneUp: () => {
      const pane = appPaneSignals(userHome, bridgeHome, { audit }).pane()
      return pane.kind === 'ok' && pane.panePid > 0
    },
    paneGone: (ours?: (pid: number) => boolean) =>
      appPaneGone(appPaneSignals(userHome, bridgeHome, { audit, mainClaudeUp, ours })),
  }
}
