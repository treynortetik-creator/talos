// The supervisor's wiring for Main's restart on request (main-request.ts RestartActor, main-restart-check.ts): what it reads
// for the reasons, Main's start and stop, the owner's devices, the known threads, and the one line to the default thread.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { JwkP256T, MainLaunchConfig, PtyHost } from '@talos-app/protocol'
import { postSystemRow } from '../system-post.ts'
import { launchIsApproved } from './launch-approval.ts'
import { buildLaunchEnv, processEnv } from './launch-env.ts'
import type { LoginEnvCache } from './login-env.ts'
import type { MainSupervisor } from './main.ts'
import { RestartActor, type RestartActorDeps } from './main-request.ts'
import type { MainStateExtras } from './main-state.ts'
import { phoneThread, readAppConfig } from './notices.ts'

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
  configPath: string
  resolveClaude: (claudePath: string, env: Record<string, string>) => string | null
  env: () => Record<string, string>
  /** The environment Main's own start looks for claude in (the login shell's PATH), or null while none is known. */
  claudeEnv?: (c: MainLaunchConfig) => Record<string, string> | null
}

/** The reasons' inputs this supervisor reads itself (config, approval, claude, the pane's clients). */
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
    approved: launchIsApproved(o.configPath, o.readCfg, c).ok,
    launchChannels: launchChannels(c.args),
    // the PATH Main starts with, not the service's own (systemd's is bare: a claude under ~/.local/bin reads as gone)
    claudeFound: o.resolveClaude(c.claudePath, o.claudeEnv?.(c) ?? o.env()) !== null,
    autoConfirmRestart: c.autoConfirmRestart,
    attached,
    sessionId,
  }
}

export function restartActorWiring(o: {
  home: string
  userHome: string
  audit: (e: string, f?: Record<string, string>) => void
  main: Pick<MainSupervisor, 'status' | 'launchEnv' | 'start' | 'stop'>
  host: Pick<PtyHost, 'clientActivities'>
  stoppedFlag: string
  configPath: string
  readConfig: (home: string, userHome: string) => MainLaunchConfig | { error: string }
  resolveClaude: (claudePath: string, env: Record<string, string>) => string | null
  loginEnv: Pick<LoginEnvCache, 'current'> // the login shell's environment, as Main's start reads it (null until read)
  extras: () => MainStateExtras | undefined
  pinnedKey: (deviceId: string) => JwkP256T | undefined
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
    extras: o.extras,
    inputs: () =>
      restartInputs({
        readCfg,
        main: o.main,
        host: o.host,
        configPath: o.configPath,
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
