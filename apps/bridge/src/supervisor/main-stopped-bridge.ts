// A Mac whose helper restarted while the owner's Stop stands (#1759): only the bridge is started, never Main, so the phone keeps saying
// "stopped" and its Start reaches this Mac. The checks are those of a start of Main (the app's seal, its sandbox profile, its pane gone).
// `run/main-sdk-live` is not written: the Mac app reads it as "Main is running".
import { resolve } from 'node:path'
import { readOsSandboxSwitch } from '../guards/os-sandbox.ts'
import { buildMainEnv } from './launch-env.ts'
import { BRIDGE_RESTART, Cancelled, type MainBridge } from './main-bridge.ts'
import type { MainDeps } from './main-deps.ts'
import type { MainSdkHost } from './main-sdk.ts'
import { launchConfigDir } from './main-sdk-config-dir.ts'
import { readyMainHome } from './main-sdk-fs.ts'
import { mainSdkOptions } from './main-sdk-options.ts'

/** How long (s) until the next look, while something a start of Main also waits for is missing. */
const WAIT_S = 15

/**
 * `wait`: something is missing, or the owner's Start or Stop came first. `from_file`: this launch gets its bridge from an MCP file (the
 * extra lock), so there is none to host. `error`: the bridge could not be started, and none is left behind.
 */
type Got = 'up' | 'wait' | 'from_file' | { error: string }

/** When to try, and what was said already. A changed config or lock switch, and the owner's Start, begin both over. */
export class StoppedBridgeHold {
  private run?: AbortController
  private key = ''
  private lookAt = Number.NEGATIVE_INFINITY
  private fails = 0
  private said = ''

  constructor(
    private readonly d: MainDeps,
    private readonly home: string,
    private readonly host: MainSdkHost,
    /** A reason says the app's pane or the settings speak against it. */
    private readonly mayLaunch: () => Promise<string | null>,
  ) {}

  /** A launch is under way. */
  get running() {
    return !!this.run
  }

  /** The owner's Start: a launch under way ends at once. */
  cancel() {
    this.reset()
    if (!this.run) return
    this.run.abort()
    this.host.bridge.cancelStart()
  }

  private reset() {
    this.lookAt = Number.NEGATIVE_INFINITY
    this.fails = 0
    this.said = ''
  }

  /** True once the bridge is up. */
  async look() {
    const key = JSON.stringify([this.d.config(), readOsSandboxSwitch(this.home)])
    if (key !== this.key) this.reset()
    this.key = key
    if (this.d.now() < this.lookAt || !this.host.holdStopped()) return false
    const run = new AbortController()
    this.run = run
    try {
      const got = await this.attach(run.signal)
      if (got === 'up') {
        this.reset()
        return this.host.holdStopped(true)
      }
      if (!run.signal.aborted) this.putOff(got)
      return false
    } finally {
      this.run = undefined
    }
  }

  private putOff(got: Exclude<Got, 'up'>) {
    if (got === 'wait') {
      this.lookAt = this.d.now() + WAIT_S
    } else if (got === 'from_file') {
      // each try would write the locked file again: none until something here changes
      this.d.audit('main_stopped_bridge_from_file')
      this.lookAt = Number.POSITIVE_INFINITY
    } else {
      if (got.error !== this.said) this.d.audit('main_stopped_bridge_failed', got)
      this.said = got.error
      const { baseMs, maxMs, giveUpAfter, slowMs } = BRIDGE_RESTART
      const ms = this.fails >= giveUpAfter ? slowMs : Math.min(baseMs * 2 ** this.fails, maxMs)
      this.fails++
      this.lookAt = this.d.now() + ms / 1000
    }
  }

  private async attach(cancelled: AbortSignal): Promise<Got> {
    const { d, mayLaunch } = this
    const bridge: MainBridge = this.host.bridge
    const gone = () => !this.host.holdStopped()
    const cfg = d.config()
    const mac = d.macSdk
    if (!mac || 'error' in cfg || mac.hold(cfg.agentDir) || (await mayLaunch())) return 'wait'
    // no await from here to attach(): a cancel() is either seen here or finds the launch and ends it
    if (cancelled.aborted || gone()) return 'wait'
    try {
      const env = buildMainEnv(d.loginEnv(), cfg.env)
      launchConfigDir(d, cfg, env)
      const bridgeHome = resolve(cfg.agentDir, env.TALOS_APP_HOME ?? this.home)
      readyMainHome(bridgeHome, d)
      const id = cfg.session.id ?? d.newSessionId()
      // the same options as Main's start, so that start finds this bridge and keeps it
      const launch = mainSdkOptions(d, bridgeHome, cfg, id, cfg.session.conversationSeen === true, env)
      const made = mac.prepare(launch.options, cfg.agentDir, bridgeHome)
      if ('reason' in made) return 'wait'
      const entry = made.options.mcpServers?.['talos-app']
      if (!entry || !('command' in entry)) return 'from_file'
      await bridge.attach(made.options, bridgeHome)
      bridge.endSession() // no Main uses it
      if (!bridge.up) throw new Error('The bridge did not start.')
      if (!gone() && !(await mayLaunch()) && !gone()) return 'up'
    } catch (e) {
      await bridge.close()
      if (e instanceof Cancelled) return 'wait'
      return { error: String((e as Error)?.message ?? e).slice(0, 200) }
    }
    await bridge.close()
    return 'wait'
  }
}
