// The supervisor's wiring for Main's restart on request (main-request.ts RestartActor, main-restart-check.ts): what it reads
// for the reasons, Main's start and stop, the owner's devices, the known threads, and the one line to the default thread.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HELPER_POLL_MS, type JwkP256T, type MainLaunchConfig, type PtyHost } from '@talos-app/protocol'
import { agentLockPath, lockHeld } from '../app-managed.ts'
import { appPaneRuns } from '../main-wake.ts'
import { bridgeLiveness, readStatusFile } from '../status-file.ts'
import { postHelperRestart, postSystemRow } from '../system-post.ts'
import { buildLaunchEnv, processEnv } from './launch-env.ts'
import type { LoginEnvCache } from './login-env.ts'
import type { MainSupervisor } from './main.ts'
import { RestartActor, type RestartActorDeps } from './main-request.ts'
import type { MainStateExtras } from './main-state.ts'
import { phoneThread, readAppConfig } from './notices.ts'
import { PhoneRestart } from './phone-restart.ts'

const DEV_FLAG = '--dangerously-load-development-channels'

/** The channels a launch's args pass after the development-channels flag (up to the next option). */
export function launchChannels(args: readonly string[]): string[] {
  const i = args.indexOf(DEV_FLAG)
  if (i < 0) return []
  const out: string[] = []
  for (let k = i + 1; k < args.length && !(args[k] as string).startsWith('-'); k++) out.push(args[k] as string)
  return out
}

/** Thread ids this computer knows: config.json's `threads[].id` and workers.json's `threads` keys; unreadable files give none. */
export function knownThreadIds(home: string): Set<string> {
  const ids = new Set<string>()
  try {
    const c = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { threads?: Array<{ id?: unknown }> }
    for (const t of c.threads ?? []) if (typeof t?.id === 'string') ids.add(t.id)
  } catch {
    // none from it
  }
  try {
    const w = JSON.parse(readFileSync(join(home, 'workers.json'), 'utf8')) as { threads?: Record<string, unknown> }
    for (const id of Object.keys(w.threads ?? {})) ids.add(id)
  } catch {
    // none from it
  }
  return ids
}

type RestartInputsDeps = {
  readCfg: () => MainLaunchConfig | { error: string }
  main: Pick<MainSupervisor, 'status' | 'launchEnv'>
  host: Pick<PtyHost, 'clientActivities'>
  resolveClaude: (claudePath: string, env: Record<string, string>) => string | null
  env: () => Record<string, string>
  /** The environment Main's own start looks for claude in (the login shell's PATH), or null while none is known. */
  claudeEnv?: (c: MainLaunchConfig) => Record<string, string> | null
}

/** The reasons' inputs this supervisor reads itself (config, claude, the pane's clients). */
export async function restartInputs(o: RestartInputsDeps): ReturnType<RestartActorDeps['inputs']> {
  const c = o.readCfg()
  const started = o.main.launchEnv()
  const sdk = started?.known ? started.env.TALOS_APP_MAIN_RUNTIME === 'sdk' : !('error' in c) && c.runtime === 'sdk'
  const clients = sdk ? [] : await o.host.clientActivities()
  const attached = clients === null ? null : clients.length > 0
  const sessionId = o.main.status().sessionId
  if ('error' in c)
    return {
      configOk: false,
      agentDirExists: false,
      devChannels: false,
      approved: false,
      launchChannels: [],
      claudeFound: false,
      autoConfirmRestart: false,
      attached,
      sessionId,
    }
  return {
    configOk: true,
    agentDirExists: existsSync(c.agentDir),
    devChannels: c.runtime !== 'sdk' && c.args.includes(DEV_FLAG),
    approved: false, // no launch is root-approved here
    launchChannels: launchChannels(c.args),
    // the PATH Main starts with, not the service's own (systemd's is bare: a claude under ~/.local/bin reads as gone)
    claudeFound: o.resolveClaude(c.claudePath, o.claudeEnv?.(c) ?? o.env()) !== null,
    autoConfirmRestart: c.autoConfirmRestart,
    attached,
    sessionId,
  }
}

/** Where the Mac app's pane stands after a failed SDK start: up once its child runs and that pane's own bridge is connected. */
export function appPaneState(home: string, takesMain: boolean, nowMs: number): 'no' | 'coming' | 'up' {
  if (!takesMain) return 'no'
  if (!appPaneRuns(home, nowMs)) return 'coming'
  const b = bridgeLiveness(join(home, 'status.json'), nowMs)
  return b.state === 'live' && b.relayConnected ? 'up' : 'coming'
}

export function restartActorWiring(o: {
  home: string
  userHome: string
  audit: (e: string, f?: Record<string, string>) => void
  main: Pick<MainSupervisor, 'status' | 'launchEnv' | 'start' | 'stop'>
  host: Pick<PtyHost, 'clientActivities'>
  stoppedFlag: string
  readConfig: (home: string, userHome: string) => MainLaunchConfig | { error: string }
  resolveClaude: (claudePath: string, env: Record<string, string>) => string | null
  loginEnv: Pick<LoginEnvCache, 'current'> // the login shell's environment, as Main's start reads it (null until read)
  extras: () => MainStateExtras | undefined
  pinnedKey: (deviceId: string) => JwkP256T | undefined
  /** This supervisor holds the lock, proven now (lock.ts holdsLock). Required, so a caller that forgets it does not typecheck. */
  holdsLock: () => boolean
  /** The supervisor's own first start of Main is not over yet. */
  firstStartRuns: () => boolean
  /** A start of Main is queued or running, whoever asked for it (MainRuntime.startRuns). */
  startRuns: () => boolean
  /** Ends the bridge this supervisor hosts (MainRuntime.closeBridge). Required, so a merge that loses it does not typecheck. */
  closeBridge: () => Promise<void>
  /** Retries that bridge when the start brought none (MainRuntime.reviveBridge). Required for the same reason. */
  reviveBridge: () => Promise<void>
  /** A live Mac app brings a Main that is down back in its pane (MainRuntime.appTakesMain). Required for the same reason. */
  appTakesMain: () => Promise<boolean>
  closeBridgeMs?: number
  /** The wall clock the bridge's status file is judged by (a test moves it). */
  bridgeNow?: () => number
}): RestartActor {
  const readCfg = () => o.readConfig(o.home, o.userHome)
  return new RestartActor({
    home: o.home,
    audit: o.audit,
    now: () => performance.now() / 1000,
    wallMs: () => Date.now(),
    launchedAtMs: Math.trunc(Date.now()),
    status: () => o.main.status(),
    appRunsPane: () => o.main.status().paneRunBy === 'app',
    holdsLock: o.holdsLock,
    firstStartRuns: o.firstStartRuns,
    startRuns: o.startRuns,
    extras: o.extras,
    inputs: () =>
      restartInputs({
        readCfg,
        main: o.main,
        host: o.host,
        resolveClaude: o.resolveClaude,
        env: processEnv,
        // claude is looked for on the PATH Main starts with (the login shell's), not this service's bare one
        claudeEnv: (c) => {
          // Main's own start first, then the login cache; null leaves the service's own PATH
          const started = o.main.launchEnv()
          if (started?.known) return started.env
          const e = o.loginEnv.current()
          return e ? buildLaunchEnv(e, c.env) : null
        },
      }),
    ownerStopped: () => existsSync(o.stoppedFlag),
    stop: () => o.main.stop({ quiet: true }),
    start: () => o.main.start(),
    closeBridge: o.closeBridge,
    reviveBridge: o.reviveBridge,
    appPane: async () => appPaneState(o.home, await o.appTakesMain(), (o.bridgeNow ?? Date.now)()),
    ...(o.closeBridgeMs ? { closeBridgeMs: o.closeBridgeMs } : {}),
    bridgeBroken: () => {
      const b = bridgeLiveness(join(o.home, 'status.json'), (o.bridgeNow ?? Date.now)())
      return !(b.state === 'live' && b.relayConnected)
    },
    pinnedKey: o.pinnedKey,
    knownThread: (id) => knownThreadIds(o.home).has(id),
    post: async (text) => {
      let app = readAppConfig(undefined)
      try {
        app = readAppConfig(JSON.parse(readFileSync(join(o.home, 'config.json'), 'utf8')))
      } catch {
        // no config.json yet: the defaults
      }
      // a system row, signed with the bridge key in this process: never through a command an agent could run too
      await postSystemRow({ ...processEnv(), TALOS_APP_HOME: o.home }, phoneThread(app), text)
    },
  })
}

type PhoneAskDeps = {
  home: string
  main: Pick<MainSupervisor, 'status'>
  /** The Mac app runs and holds its agent lock: false, true, or undefined (cannot tell). */
  appRunning: () => Promise<boolean | undefined>
  now?: () => number
}

/**
 * Should this supervisor ask the relay for the owner's restart tap now? Asking tells the phone a restart can work, so only when it
 * can: the bridge is not connected (it takes the tap itself), no newer computer took this one's place, and somebody here acts on the
 * request. For a CLI agent that is the Mac app, so with the app closed the phone is not offered a button that does nothing.
 */
export async function shouldAskForPhoneRestart(o: PhoneAskDeps): Promise<boolean> {
  const path = join(o.home, 'status.json')
  if (readStatusFile(path)?.mode === 'superseded') return false
  const bridge = bridgeLiveness(path, (o.now ?? Date.now)())
  if (bridge.state === 'live' && bridge.relayConnected) return false
  return o.main.status().paneRunBy !== 'app' || (await o.appRunning()) === true
}

/** Asks on its own timer, so a relay that does not answer never holds up supervision. Returns the stop. */
export function watchPhoneRestarts(o: {
  home: string
  userHome: string
  main: Pick<MainSupervisor, 'status'>
  audit: RestartActorDeps['audit']
  pinnedKey: (deviceId: string) => JwkP256T | undefined
  active: () => boolean
}): () => void {
  const phone = new PhoneRestart({
    home: o.home,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    audit: o.audit,
    pinnedKey: o.pinnedKey,
    active: o.active,
    // an SDK agent the owner stopped while the Mac app holds the pane: nobody takes the request, and "try again" would be wrong
    ownerStopped: () => {
      const s = o.main.status()
      return s.phase === 'stopped' && s.stopReason === 'user'
    },
    call: (body) => postHelperRestart({ ...processEnv(), TALOS_APP_HOME: o.home }, body),
  })
  const appRunning = () => lockHeld(agentLockPath(o.userHome))
  let asking = false
  const timer = setInterval(async () => {
    if (asking || !o.active()) return
    asking = true
    try {
      if (await shouldAskForPhoneRestart({ home: o.home, main: o.main, appRunning })) await phone.poll()
    } catch {
      // no network, or no relay set up yet: asked again at the next turn
    } finally {
      asking = false
    }
  }, HELPER_POLL_MS)
  return () => clearInterval(timer)
}
