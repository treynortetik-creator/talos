import { join, resolve } from 'node:path'
import type { MainStatus } from '@talos-app/protocol'
import { removeFile } from '../fsutil.ts'
import { appWillFallBack, holdMainInbound, MAIN_SWITCH_REFRESH_MS, MAIN_TURN_FILE } from '../main-wake.ts'
import type { ExpiryLine } from '../sdk-thread/auth-expiry.ts'
import type { MainAskCards } from '../sdk-thread/main-asks.ts'
import type { SdkMessage, SdkQueryFn } from '../sdk-thread/port.ts'
import { holdMainTerminalHandover, mainTerminalRequested } from '../sdk-thread/terminal-flip.ts'
import { keepMainReset } from '../wake-me/limit-reset.ts'
import { escHintShown } from '../worker-lifecycle/index.ts'
import { APP_PANE_WAIT_LINE, AppPaneMain, type PaneMain } from './app-pane-main.ts'
import { offenders, procTable } from './bg-work.ts'
import { superviseHost } from './host-platform.ts'
import { MainSupervisor } from './main.ts'
import { FALLBACK_REASONS } from './main-app-speaks.ts'
import type { MainDeps } from './main-deps.ts'
import { dropHelpersNote } from './main-helpers-note.ts'
import { followMainMode, restoredPaneArgs } from './main-permission-state.ts'
import { MainSdkHost } from './main-sdk.ts'
import { switchRefusal } from './main-sdk-config-dir.ts'
import { signInRefused } from './main-sdk-limits.ts'
import { StoppedBridgeHold } from './main-stopped-bridge.ts'
import { StoppedMainClaim } from './main-stopped-claim.ts'
import { NoPaneHost } from './no-pane-host.ts'
import { claudeIsReady, draftPresent, stripEscapes } from './screen.ts'

/**
 * A Mac: the app runs Main's pane (`cli`), and this says whether that pane is gone (app-pane-main.ts appPaneGone). `ours`: is this pid
 * a bridge this supervisor spawned itself (MainBridge.owns)? Its bridge.pid is not the app's pane.
 */
export type MacMain = {
  paneGone: (ours?: (pid: number) => boolean) => Promise<boolean>
  /** The app says its pane runs Main now. */
  paneUp?: () => boolean
  /** The Talos app's process runs. One that cannot be told counts as running: Main is never kept from an app that may be there. */
  appHere?: () => Promise<boolean>
  /** A live bridge that is not `ours` holds Main's channel (someone started Claude by hand). */
  otherBridge?: (ours: (pid: number) => boolean) => boolean
}

/** How often an owner-stopped Main is published again (the health beat reads main-state for 15 s). */
const STOPPED_SAY_MS = 5_000
/** How often (s) a Main handed to the app is looked at, for an app that left. */
const APP_LEFT_LOOK_S = 15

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
  /** Only something Main started is in the way of leaving the terminal. It can run for days, so messages are not held until it has ended. */
  private waitsForWork = false
  private fleetRefusalReported = false
  private halted = false
  /** A Mac: the SDK gave up and Main moved to the app's pane side. No SDK start comes of the config alone until an explicit start (or a config that says cli). */
  private gaveUp = false
  /** A Mac: tells an app that opens to wait while the stopped Main and its bridge are still here. */
  private readonly claim: StoppedMainClaim
  private appLeftLookAt = Number.NEGATIVE_INFINITY
  /** A Mac: the bridge alone for a Stop that stood when the helper started (#1759). */
  private readonly stoppedBridge?: StoppedBridgeHold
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
        paneModeFollow: (dir, env, from, to) => followMainMode(resolve(dir, env.TALOS_APP_HOME ?? home), from, to, d),
      })
    const mayLaunch = mac
      ? async () => {
          const c = d.config()
          if ('error' in c || c.runtime !== 'sdk') return 'Main waits: the owner now wants the pane'
          // the bridge this supervisor just spawned writes bridge.pid too: it must not read as the app’s pane coming back
          return (await mac.paneGone((pid) => this.sdk.bridge.owns(pid))) ? null : APP_PANE_WAIT_LINE
        }
      : undefined
    this.sdk = new MainSdkHost(d, home, queryFn, undefined, cards, mayLaunch)
    this.stoppedBridge = mayLaunch && new StoppedBridgeHold(d, home, this.sdk, mayLaunch)
    this.active = this.cli
    this.claim = new StoppedMainClaim(d.wallMs, d.audit)
    const other = mac?.otherBridge
    // with Main stopped nothing but the retry needs the channel: it never takes it from a session that holds it
    if (other) this.sdk.bridge.mayRelaunch = () => !this.sdkGaveUp() || !other((pid) => this.sdk.bridge.owns(pid))
  }
  private bridgeHome(cfg = this.d.config()) {
    return 'error' in cfg
      ? this.home
      : resolve(cfg.agentDir, this.active.launchEnv()?.env.TALOS_APP_HOME ?? cfg.env.TALOS_APP_HOME ?? this.home)
  }
  /** A turn the SDK host left cut is not Main's to continue once Main has run on the pane; the pane's own session goes on. */
  private clearCutMarkerOnPane() {
    // a Mac: the app runs the pane and this side never has its pid, so the app's own word counts
    const onPane = this.mac ? this.mac.paneUp?.() === true : this.cli.status().panePid !== null
    if (!onPane) return // only waiting for the app's pane: what was cut still counts
    this.dropCutMarker()
    dropHelpersNote(this.bridgeHome())
    keepMainReset(this.bridgeHome(), undefined) // Claude Code in a terminal waits for a limit itself: no wake of ours
  }
  private dropCutMarker() {
    removeFile(join(this.bridgeHome(), MAIN_TURN_FILE))
  }
  private writeHold(home: string) {
    holdMainInbound(home, true)
    this.heldHome = home
    this.heldAt = this.d.wallMs()
    this.waitsForWork = false
  }
  private releaseHold() {
    if (this.heldHome) holdMainInbound(this.heldHome, false)
    this.heldHome = undefined
    this.waitsForWork = false
  }
  /** A pane this process can start: not the Mac app's (cli there runs nothing, and the app still reads runtime sdk), not a host with no tmux. */
  private canFallBack() {
    return !this.mac && !(this.d.host instanceof NoPaneHost)
  }
  /** The SDK could not resume Main's conversation where no pane can take over: Main stays stopped, and the owner is told once what to do. On a Mac the app speaks (it falls back to its pane). */
  private resumeMissingSaid?: string
  private sayResumeMissing() {
    const c = this.d.config()
    const id = this.sdk.missingFor
    if (id === null || 'error' in c || id !== c.session.id || this.canFallBack() || this.resumeMissingSaid === id)
      return
    this.resumeMissingSaid = id
    this.d.audit('main_sdk_resume_missing_stopped')
    if (this.mac && appWillFallBack(this.bridgeHome(), this.d.wallMs())) return // a live app that falls back to its pane says so itself (#1814): no second, conflicting line
    this.d.tell?.({
      kind: 'sdk_line',
      stopped: true,
      // the Mac app has a Settings screen; a Linux or WSL host with no tmux has none and cannot run a pane (#1815)
      text: this.mac
        ? 'Main could not resume this conversation under the SDK, so it stays stopped. Switch Main back to Terminal in Settings, then start it again.'
        : "Main could not resume this conversation under the SDK, so it stays stopped: the conversation is not in the SDK's Claude config folder. Set CLAUDE_CONFIG_DIR in the env of supervisor.json to the folder it lives in, or install tmux 3.2 or newer and restart Talos so Main can run in a terminal.",
    })
  }
  private forgetGaveUp() {
    this.gaveUp = false
    if (this.appPane) this.appPane.gaveUp = undefined
  }
  /** A Mac: the SDK ended for good and Main is still on this side. A signed-out start is not a give-up: it waits on a fresh token. Nor is one
   *  that could not read the account (offline, say): the pane would do no better, and the owner's next message tries again. */
  private sdkGaveUp() {
    const s = this.sdk.status()
    return (
      !!this.mac &&
      this.active === this.sdk &&
      s.phase === 'stopped' &&
      !!s.stopReason &&
      FALLBACK_REASONS.has(s.stopReason) &&
      !s.accountUnread &&
      !this.sdk.signedOut()
    )
  }
  /** A live Mac app takes Main back to its pane when the SDK gives up: its fresh heartbeat says so, and its process is there. */
  private async appWillTake() {
    if (!this.mac || this.d.macSdk?.recovery?.() || !appWillFallBack(this.bridgeHome(), this.d.wallMs())) return false
    return (await this.mac.appHere?.()) ?? true
  }
  /** Main is down and a live app brings it back in its pane, or is about to (the owner's restart is followed by this). */
  async appTakesMain() {
    if (this.ownerStopped || (this.status().paneRunBy !== 'app' && !this.sdkGaveUp())) return false
    return this.appWillTake()
  }
  /**
   * A Mac: the SDK ended for good (crash loop, clean-exit loop, failed start). The stdio bridge it hosts is still up, or still retried, and bridge.pid
   * names it, which the app's pane start would take for another Claude: it is closed here, and Main goes to the app's pane side with the stop kept in the
   * status (the app reads it to fall back). Any later SDK start must pass `paneGone` again, and the SDK host is no longer ticked, so it cannot retry beside the pane.
   * With no live app to take Main over nobody else would bring it back, so all of it stays here: the bridge and its own retry, Restart from the phone,
   * and after a failed start (not after a crash loop) the try at the owner's next message. Looked at again at every tick: the app gets Main as soon as it is there, and the claim makes it wait until then.
   */
  private async settleGaveUp() {
    // With no pane coming a claim would hide Start on the Mac: the app reads it as a running agent.
    if (!this.sdkGaveUp() || this.d.macSdk?.recovery?.()) return this.claim.release()
    this.claim.hold(this.bridgeHome()) // before the look: an app that opens during it waits as well
    if (!(await this.appWillTake())) return
    const s = this.sdk.status()
    this.d.audit('main_sdk_gave_up_to_app_pane', { reason: s.stopReason ?? '' })
    this.gaveUp = true
    this.releaseHold()
    await this.waitForAppPane(false, s)
  }
  /** The app that was given Main is gone and so is its pane: the stopped SDK side is Main's again, and its bridge is retried. */
  private async takeBackFromApp() {
    if (!this.mac?.appHere || !this.gaveUp || this.ownerStopped || this.active !== this.cli) return
    if (this.d.now() - this.appLeftLookAt < APP_LEFT_LOOK_S) return
    this.appLeftLookAt = this.d.now()
    if (appWillFallBack(this.bridgeHome(), this.d.wallMs())) return // its heartbeat is not old yet
    if ((await this.mac.appHere()) || !(await this.paneGone())) return
    if (this.halted) return // the supervisor quits: nothing is started or claimed any more
    this.d.audit('main_sdk_app_left')
    this.forgetGaveUp()
    this.appPane?.left()
    this.active = this.sdk
    this.claim.hold(this.bridgeHome())
    this.sdk.bridge.retryIfDown()
    this.sayStatus()
  }
  /**
   * A Mac whose helper started while the owner's Stop stands: the bridge comes up without Main, and from then on it is as after a live
   * Stop, so the phone says stopped and its Start works (#1759). Only the owner's Start starts Main.
   */
  private async bridgeWhileStopped() {
    // a queued Start goes first: a tick queued before it must not begin another launch ahead of it
    if (!this.ownerStopped || this.gaveUp || this.startRuns) return
    if (await this.stoppedBridge?.look()) this.active = this.sdk
  }
  private desired() {
    const c = this.d.config()
    if ('error' in c) return this.active
    if (c.sdkRefusedForFleetLead && !this.fleetRefusalReported) this.d.audit('main_sdk_fleet_lead_refused')
    this.fleetRefusalReported = !!c.sdkRefusedForFleetLead
    if (c.runtime !== 'sdk') {
      this.forgetGaveUp()
      this.sdk.missingFor = null
      return this.cli
    }
    // A previous handover no longer applies. The usual pane-gone check still gates the switch.
    if ((this.gaveUp || this.sdk.missingFor) && this.d.macSdk?.recovery?.()) {
      this.forgetGaveUp()
      this.sdk.missingFor = null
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
  get bridge() {
    return this.sdk.bridge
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
  /** A thread session's message, for the flag the Mac app's sign-in reads. It reads it only while Main is on the SDK. */
  threadSignIn(msg: SdkMessage) {
    if (this.active === this.sdk || !signInRefused(msg)) this.d.signInNeed?.message(msg)
  }
  /** The sign-in line as the owner can act on it: the app's menu starts a new login only for Main on the SDK. */
  signInLine(line: ExpiryLine | null | undefined): ExpiryLine | null {
    if (!line || line === 'card' || (this.mac && this.active === this.sdk)) return line ?? null
    return line === 'computer' ? 'computer_no_menu' : 'card_once_heard_no_menu'
  }
  launchEnv() {
    return this.active.launchEnv()
  }
  halt() {
    this.halted = true
    this.releaseHold()
    this.active.halt()
    if (this.mac && this.active !== this.sdk) this.sdk.halt() // a bridge that is just being started for a stopped Main (#1759)
  }
  sdkIdle() {
    return this.sdk.idle()
  }
  async idle() {
    await this.queue
    await this.active.idle()
    if (this.halted) this.claim.release() // only now is the bridge closed: an app that waits on the claim must not meet it
  }
  detach() {
    this.active.detach()
  }
  /** The supervisor's own first start of Main (attachOrStart) is not over yet: it can hang for minutes. */
  firstStartRuns = false
  private starts = 0
  /** A start is queued or running, whoever asked for it. It can hang for minutes, and Main can still read as stopped at its beginning. */
  get startRuns() {
    return this.starts > 0
  }
  private starting(fn: () => Promise<void>) {
    this.starts++
    return this.serial(fn).finally(() => {
      this.starts--
    })
  }
  attachOrStart(allow: boolean) {
    this.firstStartRuns = true
    return this.starting(async () => {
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
      await this.settleGaveUp()
    }).finally(() => {
      this.firstStartRuns = false
    })
  }
  start(opts: { anyway?: boolean } = {}) {
    this.stoppedBridge?.cancel() // a bridge launch that hangs must not hold the owner's Start up
    return this.starting(async () => {
      this.ownerStopped = false
      this.forgetGaveUp()
      this.resumeMissingSaid = undefined // a later identical failure is a new one for the owner (#1815)
      if (this.appPane) this.appPane.ownerStopped = false // never a stale stopped line on a later switch back (Opus R1-2)
      if (
        this.active.status().panePid === null &&
        ['idle', 'stopped', 'blocked'].includes(this.active.status().phase)
      ) {
        const next = this.desired()
        if (this.mac && next === this.sdk && this.active === this.cli) {
          if (!(await this.paneGone())) return this.waitForAppPane(true)
          // a Stop came meanwhile: the SDK would not start, and as the active host it would keep the stopped bridge from coming up (#1759)
          if (this.sdk.stopPending()) return
        }
        this.active = next
      }
      if (this.active === this.cli) {
        await this.sdk.bridge.close()
        await this.cli.start(opts)
        this.clearCutMarkerOnPane()
      } else {
        this.sdk.restartAsked()
        await this.sdk.start()
        await this.settleGaveUp()
      }
    })
  }
  stop(opts: { quiet?: boolean; byOwner?: boolean } = {}) {
    const applied = this.sdk.requestStop()
    return this.serial(async () => {
      this.ownerStopped = true
      this.switching = false
      this.releaseHold()
      this.dropCutMarker() // also while Main waits for the app's pane, when the SDK host that clears its own marker does not run
      if (!opts.quiet) {
        dropHelpersNote(this.bridgeHome())
        keepMainReset(this.bridgeHome(), undefined) // he stopped Main: it does not go on by itself at the reset
      }
      await this.active.stop(opts)
    }).finally(applied)
  }
  /** The start of SDK Main that a sign-in found running: its child may hold the old login. Any other start has the new one. */
  private oldLogin?: { startId: string | undefined; failed: boolean }
  /** SDK Main runs on the login from before a sign-in, and is started again once it is idle. */
  private waitsForSignInRestart() {
    const { phase, startId } = this.sdk.status()
    return (
      this.active === this.sdk &&
      phase === 'running' &&
      this.oldLogin !== undefined &&
      this.oldLogin.startId === startId
    )
  }
  /** Main failed to sign in. True: it did so on the old login, and is about to start with the new one, so nobody needs to sign in. */
  oldLoginFailed(): boolean {
    if (!this.oldLogin || !this.waitsForSignInRestart()) return false
    this.oldLogin.failed = true
    return true
  }
  /**
   * Claude is signed in again. True: SDK Main sees to its own restart, and must not be stopped (a stop cuts its turn and removes the
   * cut-turn marker): `renewSignIn` restarts a running one, now or once it is idle, and one that crashed or waits to start does so by itself.
   */
  async restartAfterSignIn(): Promise<boolean> {
    if (this.active !== this.sdk) return false
    const { phase, startId } = this.sdk.status()
    if (phase === 'cleaning_up' || phase === 'waiting_to_restart' || this.sdk.startsLater()) return true
    if (phase !== 'running') return false
    this.oldLogin = { startId, failed: false }
    await this.renewSignIn()
    return true
  }
  /** One step in the queue, so no Stop, Restart or turn comes between the look and the start. It never starts a Main that is down. */
  async renewSignIn() {
    if (!this.waitsForSignInRestart()) return
    await this.serial(async () => {
      if (!this.oldLogin || !this.waitsForSignInRestart() || this.switching) return // a runtime switch starts Main itself
      // a background agent is waited for too, but not once the old login has failed: it can't go on either
      if (!(this.oldLogin.failed ? this.sdk.turnIdle() : this.sdk.restIdle())) return
      this.starts++ // `startRuns`: a Restart from the phone must see this start, as any other
      try {
        await this.sdk.stop({ quiet: true })
        await this.sdk.start()
        await this.settleGaveUp()
      } finally {
        this.starts--
      }
    })
  }
  /**
   * Ends the bridge this supervisor hosts for the SDK (the owner's restart of a hung or disconnected one): the next start launches a
   * new one. It runs in the queue, so it lands between a stop and the start after it. A pane's Main hosts none: nothing to close.
   */
  closeBridge() {
    return this.serial(async () => {
      if (this.active === this.sdk) await this.sdk.bridge.closeForRestart()
    })
  }
  /** The owner's restart is over (started, failed, waiting, or stopped by the owner): a bridge it closed and did not replace is retried. */
  reviveBridge() {
    return this.serial(async () => {
      if (this.active === this.sdk) this.sdk.bridge.retryIfDown()
    })
  }
  private paneGone() {
    return this.mac ? this.mac.paneGone() : Promise.resolve(true)
  }
  private async waitForAppPane(wanted: boolean, gaveUp?: MainStatus) {
    // after a give-up the bridge can be asked for again (takeBackFromApp)
    await (gaveUp ? this.sdk.bridge.closeForRestart() : this.sdk.bridge.close())
    this.claim.release() // only now: the app waits for it
    this.active = this.cli
    if (this.appPane) {
      this.appPane.gaveUp = gaveUp
      this.appPane.waiting = wanted
      this.appPane.ownerStopped = !wanted && this.ownerStopped
    }
    await this.cli.tick()
  }
  tick() {
    // a bridge launch for a stopped Main can hang for a minute: ticks would only pile up behind it
    if (this.stoppedBridge?.running) return Promise.resolve()
    return this.serial(async () => {
      this.sdk.checkAppSpoke()
      const desired = this.desired()
      if (desired === this.sdk) await this.takeBackFromApp()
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
      // stopped, and the owner now wants the terminal: the app's pane must not meet the bridge that was kept for the phone
      if (
        this.mac &&
        this.ownerStopped &&
        this.active === this.sdk &&
        desired === this.cli &&
        this.sdk.status().phase === 'stopped'
      )
        await this.waitForAppPane(false)
      if (this.mac && this.active === this.cli && !this.switching) {
        this.clearCutMarkerOnPane()
        // cli to sdk on a Mac: nothing of ours stops. The SDK starts once the app's pane is gone, never before.
        const wants = desired === this.sdk && !this.ownerStopped && !this.gaveUp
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
          if (desired === this.sdk) await this.bridgeWhileStopped()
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
        const waited = this.active === this.cli && this.waitsForWork
        if (waited) {
          // the work has ended: messages are held again, and the next look switches
          if (!this.cliWorkRuns()) this.writeHold(this.bridgeHome())
        } else if (this.active === this.cli && !this.heldHome) {
          const home = this.bridgeHome()
          this.writeHold(home)
        } else if (this.heldHome && this.d.wallMs() - this.heldAt >= MAIN_SWITCH_REFRESH_MS) {
          // The bridge ignores an old hold, so one that still waits is written again.
          this.writeHold(this.heldHome)
        }
        const idle = !waited && (this.active === this.sdk ? this.sdk.restIdle() : await this.cliTurnIdle())
        if (idle && this.active === this.cli && this.cliWorkRuns()) {
          this.releaseHold()
          this.waitsForWork = true
        } else if (idle) {
          // The idle check can be slow; the stop that follows can be too. The hold must still be fresh for both.
          if (this.heldHome) this.writeHold(this.heldHome)
          if (this.active === this.sdk) holdMainTerminalHandover(this.bridgeHome(), this.d.wallMs())
          this.switching = true
          await this.active.stop({ quiet: true })
        }
      }
      // the SDK start failed and left its host stopped (not the owner's Stop), and the owner now wants the pane: the pane becomes
      // the active host here and now. The stopped SDK host is not ticked: a message that arrives in this tick would restart it (the
      // retry after a refused start), beside the pane, and launchEnv() and clientActivities() would keep reporting SDK Main (#1815)
      if (
        !this.switching &&
        desired === this.cli &&
        this.active === this.sdk &&
        this.sdk.status().phase === 'stopped' &&
        this.sdk.status().stopReason !== 'user'
      ) {
        this.active = this.cli
        this.releaseHold()
        await this.sdk.bridge.close()
        this.claim.release()
        await this.cli.start()
        return this.clearCutMarkerOnPane()
      }
      await this.active.tick()
      await this.settleGaveUp()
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
  /**
   * A stop the owner chose stands for hours, and so can a give-up with no app to take Main: say it again every few seconds, so run/main-state
   * (read only while under 15 s old) keeps telling the phone (#1655).
   */
  private stoppedSaidAt = 0
  private saySoStopped() {
    // only the SDK host: its bridge stays connected after a stop and carries the beat; the app's stand-in has no bridge up
    if (this.active !== this.sdk) return
    const s = this.active.status()
    if (s.phase !== 'stopped' || (s.stopReason !== 'user' && !s.accountUnread && !this.sdkGaveUp())) return
    if (this.d.wallMs() - this.stoppedSaidAt >= STOPPED_SAY_MS) this.sayStatus()
  }
  private sayStatus() {
    this.stoppedSaidAt = this.d.wallMs()
    try {
      this.d.publish(this.active.status())
    } catch {
      this.d.audit('publish_failed')
    }
  }
  /** No turn and no draft. A screen that cannot be read counts as a turn. */
  private async cliTurnIdle() {
    // with its colours: without them the grey hint in an empty box reads as a draft
    const escaped = (await this.d.host.visibleRowsEscaped?.()) ?? null
    const rows = escaped?.map(stripEscapes)
    return !!escaped && !!rows && claudeIsReady(rows) && draftPresent(escaped) === false && !escHintShown(rows)
  }
  /** Something that Main started still runs. What cannot be read counts as work. */
  private cliWorkRuns() {
    const pid = this.d.host.childPid()
    const table = (this.d.procTable ?? procTable)()
    // a Mac has no /proc: a second home's supervisor there cannot look
    if (!table) return superviseHost.platform !== 'darwin'
    return pid === null || offenders(table, pid).length > 0
  }
}
