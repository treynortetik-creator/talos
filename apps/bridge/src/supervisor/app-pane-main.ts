// A Mac's Main on `cli`: the Mac app's Supervisor runs the pane, so this supervisor runs nothing for Main (no pane, no tmux). This is the
// stand-in MainRuntime holds for the `cli` side there, and the check that the app's pane is gone before the SDK may take Main over.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_PANE_BY_APP_LINE, type MainStatus } from '@talos-app/protocol'
import { agentLockPath, lockHeld } from '../app-managed.ts'
import { isOurBridge, type PidRecord } from '../lifecycle.ts'
import {
  APP_HOLD_LOCKED_MAX_AGE_MS,
  appSwitchHold,
  futureOnce,
  MAIN_APP_PANE_FILE,
  MAIN_SWITCH_MAX_AGE_MS,
  stampAge,
} from '../main-wake.ts'
import type { MainDeps } from './main-deps.ts'

/** What MainRuntime asks of the `cli` side. MainSupervisor is one; AppPaneMain is the other (a Mac). */
export type PaneMain = {
  status(): MainStatus
  signedOut(): boolean
  launchEnv(): { known: boolean; env: Record<string, string> } | null
  halt(): void
  detach(): void
  idle(): Promise<void>
  attachOrStart(allow: boolean): Promise<void>
  start(opts?: { anyway?: boolean }): Promise<void>
  stop(opts?: { quiet?: boolean }): Promise<void>
  tick(): Promise<void>
}

export const APP_PANE_WAIT_LINE = 'Main: waiting for the app to say its pane has ended, then it moves to the SDK'
/** The SDK is wanted and a stop holds Main off it (#1555): stopped, so the app offers Restart (helperStopped), not a pane line. */
export const SDK_HELD_STOPPED_LINE = 'Main is stopped. Choose Start my agent in the Talos menu to start it.'

type Deps = Pick<MainDeps, 'config' | 'publish' | 'audit'>

export class AppPaneMain implements PaneMain {
  private state: MainStatus = { phase: 'idle', sessionId: null, panePid: null, bridgeLive: false, restarts: [] }
  private said = ''
  /** The SDK is wanted and waits for the app's pane to end: the status says so (MainRuntime sets it before each tick). */
  waiting = false
  /** The SDK is wanted and a stop stands: the status says stopped, still the app's pane side (MainRuntime sets it before each tick, #1555). */
  ownerStopped = false
  /** The SDK gave up (crash loop, clean-exit loop, failed start) and Main is the app's pane side now: this is the stop it ended with, published as it was
   * (the app reads it from supervisor-status.json to fall back to its pane). Cleared by MainRuntime when an SDK start is wanted again. */
  gaveUp?: MainStatus
  constructor(private readonly d: Deps) {}
  status() {
    return { ...this.state, restarts: [] }
  }
  signedOut() {
    return false
  }
  launchEnv() {
    return null
  }
  halt() {}
  detach() {}
  idle() {
    return Promise.resolve()
  }
  attachOrStart() {
    return this.tick()
  }
  start() {
    return this.tick()
  }
  stop() {
    return Promise.resolve()
  }
  /** Main went back to the SDK's side: the next hand-over is said again, also when its words are the same. */
  left() {
    this.said = ''
  }
  /** The status says who runs the pane, or why nothing starts (settings that cannot be read name their field); written when it changes. */
  tick() {
    const cfg = this.d.config()
    const bare = { sessionId: null, panePid: null, bridgeLive: false, restarts: [] }
    const next: MainStatus =
      'error' in cfg
        ? { ...bare, phase: 'stopped', stopReason: 'start_failed', note: cfg.error }
        : this.ownerStopped
          ? { ...bare, phase: 'stopped', stopReason: 'user', paneRunBy: 'app', note: SDK_HELD_STOPPED_LINE }
          : this.gaveUp && !this.waiting
            ? {
                ...bare,
                ...this.gaveUp,
                claudeSignInNeeded: undefined, // the SDK host's word, and it is not the active one here
                panePid: null,
                bridgeLive: false,
                restarts: [],
                paneRunBy: 'app',
              }
            : {
                ...bare,
                phase: 'idle',
                paneRunBy: 'app',
                note: this.waiting ? APP_PANE_WAIT_LINE : MAIN_PANE_BY_APP_LINE,
              }
    const key = JSON.stringify(next)
    this.state = next
    if (key !== this.said) {
      this.said = key
      if ('error' in cfg) this.d.audit('main_runtime_invalid', { error: cfg.error })
      try {
        this.d.publish(this.status())
      } catch {
        this.d.audit('publish_failed')
      }
    }
    return Promise.resolve()
  }
}

/** What `run/main-app-pane` says now: its fields, or why it says nothing (missing, stale, unreadable) or cannot be trusted (`future`). */
export type AppPaneRead =
  | { kind: 'ok'; active: 'cli' | 'sdk'; panePid: number }
  | { kind: 'absent' }
  | { kind: 'future' }

export type AppPaneSignals = {
  /** The app's agent lock held now: true, false, or undefined (cannot tell). */
  lock: () => Promise<boolean | undefined>
  /** The app's hold file (`run/main-sdk-switch` with the app's word), with its time. */
  hold: () => { at: number } | null
  /** A bridge that is up and is Main's: bridge.pid names a live bridge. */
  bridgeAlive: () => boolean
  /** The app's own statement of who runs Main's pane (`run/main-app-pane`). */
  pane: () => AppPaneRead
  /** The fallback when the app says nothing: is a claude process up for Main's session id (listAgents)? undefined = cannot tell. */
  mainClaudeUp: () => Promise<boolean | undefined>
  now: () => number
}

/**
 * Is the app's pane gone, so the SDK may start Main? Every one of these must hold:
 *  - no live bridge is named by bridge.pid. The bridge is the pane's own child, so it is up exactly while a pane is (the agent lock
 *    cannot say this: the app holds it for as long as it runs, not only while its pane does).
 *  - the app's hold file (written while it waits for Main to be idle and stops its pane) does not stand: a hold counts while it is
 *    fresh, and, with the app's lock held (the app rewrites it every 30 s), up to APP_HOLD_LOCKED_MAX_AGE_MS. A hold the lock does
 *    not stand behind (the app quit and left the file) does not count.
 *  - the app says so: `run/main-app-pane` is fresh (under 90 s old, not more than 5 s ahead) with `active: "sdk"` and `pane_pid: 0`.
 *    A file that is dated ahead is not trusted at all (not gone). A file that is missing or stale counts as the app not saying
 *    anything: then, only when the app's agent lock is free (the app is not running), the fallback is no claude process for Main's
 *    session id in listAgents (`claude agents --json`, the list the takeover check reads). Otherwise it waits.
 */
export async function appPaneGone(s: AppPaneSignals): Promise<boolean> {
  if (s.bridgeAlive()) return false
  const hold = s.hold()
  const lock = await s.lock()
  if (
    hold &&
    lock !== false &&
    s.now() - hold.at <= (lock === true ? APP_HOLD_LOCKED_MAX_AGE_MS : MAIN_SWITCH_MAX_AGE_MS)
  )
    return false
  const pane = s.pane()
  if (pane.kind === 'future') return false
  if (pane.kind === 'ok') return pane.active === 'sdk' && pane.panePid === 0
  if (lock !== false) return false
  return (await s.mainClaudeUp()) === false
}

export function appPaneSignals(
  userHome: string,
  bridgeHome: () => string,
  o: {
    audit?: (event: string, fields?: Record<string, string>) => void
    /** The takeover check's agent list: is a claude process up for Main's session id? */
    mainClaudeUp?: () => Promise<boolean | undefined>
    now?: () => number
    /** A bridge.pid naming a bridge this supervisor spawned itself is not the app’s pane: it does not count as alive. */
    ours?: (pid: number) => boolean
  } = {},
): AppPaneSignals {
  const now = o.now ?? (() => Date.now())
  return {
    lock: () => lockHeld(agentLockPath(userHome)),
    hold: () => appSwitchHold(bridgeHome(), now(), o.audit),
    bridgeAlive: () => {
      try {
        const rec = JSON.parse(readFileSync(join(bridgeHome(), 'bridge.pid'), 'utf8')) as PidRecord
        return (
          typeof rec?.pid === 'number' && typeof rec.started_at === 'string' && isOurBridge(rec) && !o.ours?.(rec.pid)
        )
      } catch {
        return false
      }
    },
    pane: () => {
      let f: { active?: unknown; pane_pid?: unknown; at?: unknown } | null
      try {
        f = JSON.parse(readFileSync(join(bridgeHome(), MAIN_APP_PANE_FILE), 'utf8'))
      } catch {
        return { kind: 'absent' }
      }
      if (f === null || typeof f !== 'object' || Array.isArray(f)) return { kind: 'absent' }
      const age = stampAge(f?.at, now())
      if (age === 'future') {
        futureOnce(MAIN_APP_PANE_FILE, f.at as number, o.audit)
        return { kind: 'future' }
      }
      const pid = f.pane_pid
      if (
        age !== 'fresh' ||
        (f.active !== 'cli' && f.active !== 'sdk') ||
        typeof pid !== 'number' ||
        !Number.isInteger(pid) ||
        pid < 0
      )
        return { kind: 'absent' }
      return { kind: 'ok', active: f.active, panePid: pid }
    },
    mainClaudeUp: o.mainClaudeUp ?? (async () => undefined),
    now,
  }
}
