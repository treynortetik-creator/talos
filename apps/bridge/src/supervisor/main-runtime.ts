import { join, resolve } from 'node:path'
import { removeFile } from '../fsutil.ts'
import { holdMainInbound, MAIN_SWITCH_REFRESH_MS, MAIN_TURN_FILE } from '../main-wake.ts'
import type { MainAskCards } from '../sdk-thread/main-asks.ts'
import type { SdkQueryFn } from '../sdk-thread/port.ts'
import { holdMainTerminalHandover, mainTerminalRequested } from '../sdk-thread/terminal-flip.ts'
import { escHintShown } from '../worker-lifecycle/index.ts'
import { APP_PANE_WAIT_LINE, AppPaneMain, type PaneMain } from './app-pane-main.ts'
import { type MainDeps, MainSupervisor } from './main.ts'
import { restoredPaneArgs } from './main-permission-state.ts'
import { MainSdkHost } from './main-sdk.ts'
import { switchRefusal } from './main-sdk-config-dir.ts'
import { NoPaneHost } from './no-pane-host.ts'
import { claudeIsReady, draftPresent } from './screen.ts'

/**
 * A Mac: the app runs Main's pane (`cli`), and this says whether that pane is gone (app-pane-main.ts appPaneGone). `ours`: is this pid
 * a bridge this supervisor spawned itself (MainBridge.owns)? Its bridge.pid is not the app's pane.
 */
export type MacMain = { paneGone: (ours?: (pid: number) => boolean) => Promise<boolean> }

/** How often an owner-stopped Main is published again (the health beat reads main-state for 15 s). */
const STOPPED_SAY_MS = 5_000

export class MainRuntime {
  private readonly cli: PaneMain
  private readonly appPane?: AppPaneMain
  private ownerStopped = false
  private readonly sdk: MainSdkHost
  private active: PaneMain | MainSdkHost
  private queue = Promise.resolve()
  private switching = false
  private heldHome?: string
  private heldAt = 0
  private fleetRefusalReported = false
  private halted = false
  constructor(
    private readonly home: string,
    private readonly d: MainDeps,
    queryFn?: SdkQueryFn,
    cards: MainAskCards = {}, // Main on the SDK: its asks become the owner's cards through the live bridge's hub socket
    private readonly mac?: MacMain,
  ) {
    this.appPane = mac ? new AppPaneMain(d) : undefined
    this.cli =
      this.appPane ??
      new MainSupervisor({
        ...d,
        paneArgs: (args, dir, env, id) =>
          restoredPaneArgs(resolve(dir, env.TALOS_APP_HOME ?? home), id, args, dir, env, d.tell),
      })
    this.sdk = new MainSdkHost(
      d,
      home,
      queryFn,
      undefined,
      cards,
      mac
        ? async () => {
            const c = d.config()
            if ('error' in c || c.runtime !== 'sdk') return 'Main waits: the owner now wants the pane'
            // the bridge this supervisor just spawned writes bridge.pid too: it must not read as the app’s pane coming back
            return (await mac.paneGone((pid) => this.sdk.bridge.owns(pid))) ? null : APP_PANE_WAIT_LINE
          }
        : undefined,
    )
    this.active = this.cli
  }
  private bridgeHome(cfg = this.d.config()) {
    return 'error' in cfg
      ? this.home
      : resolve(cfg.agentDir, this.active.launchEnv()?.env.TALOS_APP_HOME ?? cfg.env.TALOS_APP_HOME ?? this.home)
  }
  /** A turn the SDK host left cut is not Main's to continue once Main has run on the pane; the pane's own session goes on. */
  private clearCutMarkerOnPane() {
    if (this.cli.status().panePid === null) return
    removeFile(join(this.bridgeHome(), MAIN_TURN_FILE))
  }
  private writeHold(home: string) {
    holdMainInbound(home, true)
    this.heldHome = home
    this.heldAt = this.d.wallMs()
  }
  private releaseHold() {
    if (this.heldHome) holdMainInbound(this.heldHome, false)
    this.heldHome = undefined
  }
  /** A pane this process can start: not the Mac app's (cli there runs nothing, and the app still reads runtime sdk), not a host with no tmux. */
  private canFallBack() {
    return !this.mac && !(this.d.host instanceof NoPaneHost)
  }
  /** The SDK could not resume Main's conversation where no pane can take over: Main stays stopped, and the owner is told once what to do. */
  private resumeMissingSaid?: string
  private sayResumeMissing() {
    const c = this.d.config()
    const id = this.sdk.missingFor
    if (id === null || 'error' in c || id !== c.session.id || this.canFallBack() || this.resumeMissingSaid === id)
      return
    this.resumeMissingSaid = id
    this.d.audit('main_sdk_resume_missing_stopped')
    this.d.tell?.({
      kind: 'sdk_line',
      text: 'Main could not resume this conversation under the SDK, so it stays stopped. Switch Main back to Terminal in Settings, then start it again.',
    })
  }
  private desired() {
    const c = this.d.config()
    if ('error' in c) return this.active
    if (c.sdkRefusedForFleetLead && !this.fleetRefusalReported) this.d.audit('main_sdk_fleet_lead_refused')
    this.fleetRefusalReported = !!c.sdkRefusedForFleetLead
    if (c.runtime !== 'sdk') {
      this.sdk.missingFor = null
      return this.cli
    }
    // the SDK start found no conversation in its config folder and will not find one by trying again: the pane has it
    const missing = this.sdk.missingFor
    if (missing !== null && missing === c.session.id && this.canFallBack()) return this.cli
    // on the Mac app's home `cli` is the app's pane (AppPaneMain runs nothing): a terminal request never moves Main off the SDK here
    if (this.mac) return this.sdk
    // a supervisor with no tmux has a host that refuses every pane: a terminal request would stop the SDK for a pane that cannot start
    if (this.d.host instanceof NoPaneHost) return this.sdk
    return mainTerminalRequested(this.bridgeHome(c), this.d.wallMs()) ? this.cli : this.sdk
  }
  /** The switch to the SDK waits when the child could not run under the folder the pane runs under: said once, the pane never stopped. */
  private refusedWhy?: string
  private switchBlocked(desired: PaneMain | MainSdkHost): boolean {
    // a Mac's pane is the app's, stopped by the app: the SDK start checks its own folder (main-sdk.ts)
    if (this.mac || this.active !== this.cli || desired !== this.sdk) return false
    const why = switchRefusal(this.d, this.cli.launchEnv())
    if (!why) {
      this.refusedWhy = undefined
      return false
    }
    this.releaseHold()
    if (why !== this.refusedWhy) {
      this.refusedWhy = why
      this.d.audit('main_sdk_switch_refused', { why: 'config_dir' })
      this.d.tell?.({ kind: 'sdk_line', text: why })
    }
    return true
  }
  private serial(fn: () => Promise<void>) {
    const next = this.queue.then(() => {
      if (!this.halted) return fn()
    })
    this.queue = next.catch(() => {})
    return next
  }
  status() {
    return this.active.status()
  }
  clientActivities() {
    return this.active === this.sdk ? Promise.resolve([]) : this.d.host.clientActivities()
  }
  signedOut() {
    return this.active.signedOut()
  }
  launchEnv() {
    return this.active.launchEnv()
  }
  halt() {
    this.halted = true
    this.releaseHold()
    this.active.halt()
  }
  sdkIdle() {
    return this.sdk.idle()
  }
  async idle() {
    await this.queue
    await this.active.idle()
  }
  detach() {
    this.active.detach()
  }
  attachOrStart(allow: boolean) {
    return this.serial(async () => {
      this.ownerStopped = !allow
      // Adopt a surviving pane before considering a switch. Two Main sessions must never share the bridge.
      this.heldHome = this.bridgeHome()
      this.releaseHold()
      if (this.desired() === this.cli) {
        await this.cli.attachOrStart(allow)
        return this.clearCutMarkerOnPane()
      }
      await this.cli.attachOrStart(false)
      if (this.cli.status().panePid !== null) return this.clearCutMarkerOnPane()
      // a Mac: the app's pane may still be up (it is not ours to adopt, only to wait for)
      if (this.mac && !(allow && (await this.paneGone()))) return this.waitForAppPane(allow)
      this.active = this.sdk
      await this.sdk.attachOrStart(allow)
    })
  }
  start(opts: { anyway?: boolean } = {}) {
    return this.serial(async () => {
      this.ownerStopped = false
      if (this.appPane) this.appPane.ownerStopped = false // never a stale stopped line on a later switch back (Opus R1-2)
      if (
        this.active.status().panePid === null &&
        ['idle', 'stopped', 'blocked'].includes(this.active.status().phase)
      ) {
        const next = this.desired()
        if (this.mac && next === this.sdk && this.active === this.cli && !(await this.paneGone()))
          return this.waitForAppPane(true)
        this.active = next
      }
      if (this.active === this.cli) {
        await this.sdk.bridge.close()
        await this.cli.start(opts)
        this.clearCutMarkerOnPane()
      } else await this.sdk.start()
    })
  }
  stop(opts: { quiet?: boolean } = {}) {
    const applied = this.sdk.requestStop()
    return this.serial(async () => {
      this.ownerStopped = true
      this.switching = false
      this.releaseHold()
      await this.active.stop(opts)
    }).finally(applied)
  }
  private paneGone() {
    return this.mac ? this.mac.paneGone() : Promise.resolve(true)
  }
  private async waitForAppPane(wanted: boolean) {
    await this.sdk.bridge.close()
    this.active = this.cli
    if (this.appPane) {
      this.appPane.waiting = wanted
      this.appPane.ownerStopped = !wanted && this.ownerStopped
    }
    await this.cli.tick()
  }
  tick() {
    return this.serial(async () => {
      const desired = this.desired()
      if (desired !== this.sdk) this.refusedWhy = undefined
      this.sayResumeMissing()
      if (
        !this.switching &&
        !this.ownerStopped &&
        this.active === this.sdk &&
        desired === this.cli &&
        this.sdk.status().phase === 'stopped' &&
        this.sdk.missingFor !== null
      ) {
        // the SDK could not resume Main's conversation: its pane starts instead, with the session it already has
        this.d.audit('main_runtime_cli_fallback')
        this.d.tell?.({
          kind: 'sdk_line',
          text: 'Main could not resume this conversation under the SDK, so it is back on the terminal.',
        })
        this.active = this.cli
        this.releaseHold()
        await this.sdk.bridge.close()
        await this.cli.start()
        return this.clearCutMarkerOnPane()
      }
      if (this.mac && this.active === this.cli && !this.switching) {
        // cli to sdk on a Mac: nothing of ours stops. The SDK starts once the app's pane is gone, never before.
        const wants = desired === this.sdk && !this.ownerStopped
        if (wants && (await this.paneGone())) {
          this.d.audit('main_runtime_sdk_after_app_pane')
          this.active = this.sdk
          this.releaseHold()
          if (this.appPane) this.appPane.waiting = false
          await this.sdk.start()
        } else if (this.appPane) {
          this.appPane.waiting = wants
          // the SDK is wanted but the owner's Stop holds it: say stopped, so the app's Start reaches it (#1555)
          this.appPane.ownerStopped = desired === this.sdk && this.ownerStopped
        }
      }
      if (!this.switching && desired === this.active) this.releaseHold()
      if (
        !this.switching &&
        desired !== this.active &&
        this.active === this.sdk &&
        ['waiting_to_restart', 'starting', 'blocked'].includes(this.sdk.status().phase)
      ) {
        // a SDK that is not running (backing off after a crash, starting, or held for the app) and the owner now wants the pane:
        // nothing runs, so nothing waits for idle, and it must not start again beside the pane
        this.switching = true
        await this.sdk.stop({ quiet: true })
      }
      if (
        !this.switching &&
        desired !== this.active &&
        this.active.status().phase === 'running' &&
        !this.switchBlocked(desired)
      ) {
        if (this.active === this.cli && !this.heldHome) {
          const home = this.bridgeHome()
          this.writeHold(home)
        } else if (this.heldHome && this.d.wallMs() - this.heldAt >= MAIN_SWITCH_REFRESH_MS) {
          // The bridge ignores an old hold, so one that still waits is written again.
          this.writeHold(this.heldHome)
        }
        const idle = this.active === this.sdk ? this.sdk.turnIdle() : await this.cliTurnIdle()
        if (idle) {
          // The idle check can be slow; the stop that follows can be too. The hold must still be fresh for both.
          if (this.heldHome) this.writeHold(this.heldHome)
          if (this.active === this.sdk) holdMainTerminalHandover(this.bridgeHome(), this.d.wallMs())
          this.switching = true
          await this.active.stop({ quiet: true })
        }
      }
      await this.active.tick()
      this.saySoStopped()
      if (this.switching && this.active.status().phase === 'stopped') {
        this.switching = false
        this.active = this.desired()
        this.releaseHold()
        if (this.active === this.cli) await this.sdk.bridge.close()
        await this.active.start()
      }
    })
  }
  /** A stop the owner chose stands for hours: say it again every few seconds, so run/main-state (read only while under 15 s old) keeps telling the phone (#1655). */
  private stoppedSaidAt = 0
  private saySoStopped() {
    // only the SDK host: its bridge stays connected after a stop and carries the beat; the app's stand-in has no bridge up
    if (this.active !== this.sdk) return
    const s = this.active.status()
    if (s.phase !== 'stopped' || s.stopReason !== 'user') return
    const at = this.d.wallMs()
    if (at - this.stoppedSaidAt < STOPPED_SAY_MS) return
    this.stoppedSaidAt = at
    try {
      this.d.publish(s)
    } catch {
      this.d.audit('publish_failed')
    }
  }
  private async cliTurnIdle() {
    const rows = await this.d.host.visibleRows()
    return rows !== null && claudeIsReady(rows) && draftPresent(rows) === false && !escHintShown(rows)
  }
}
