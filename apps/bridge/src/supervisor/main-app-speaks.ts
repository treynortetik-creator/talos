// A Mac whose app said (its heartbeat, `fallback: 1`) that it takes Main back to its pane and tells the owner when the SDK gives up. The
// app never withdraws that word, so it is trusted only while the app is there to keep it, and checked afterwards: an app that does not act
// within one heartbeat leaves the bridge to tell the owner itself, so a give-up is never told by no one.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { MainStatus, MainStopReason } from '@talos-app/protocol'
import { readJsonFile } from '../fsutil.ts'
import { appWillFallBack, MAIN_APP_PANE_FILE, MAIN_SDK_FELLBACK_FILE, stampAge } from '../main-wake.ts'
import type { MainDeps } from './main-deps.ts'
import type { EndReason } from './main-sdk-limits.ts'

/** One heartbeat of the app (every 30 s, `MainAppPane.everySeconds`) and a little more. */
export const APP_SPEAKS_WAIT_MS = 35_000

/** The stops the app answers by taking Main back to its pane. */
export const FALLBACK_REASONS: ReadonlySet<string> = new Set(['crash_loop', 'clean_exit_loop', 'start_failed'])

/** Has the app done what it said: its fell-back mark is there, or its fresh heartbeat says Main is on `cli`? */
export function appFellBack(home: string, nowMs: number): boolean {
  if (existsSync(join(home, MAIN_SDK_FELLBACK_FILE))) return true
  const f = readJsonFile<{ at?: unknown; active?: unknown }>(join(home, MAIN_APP_PANE_FILE))
  return !!f && typeof f === 'object' && !Array.isArray(f) && f.active === 'cli' && stampAge(f.at, nowMs) === 'fresh'
}

export class AppSpeaksWatch {
  private due?: { reason: MainStopReason; at: number }

  /**
   * A stop has just ended Main on the SDK: does the app speak for it? True only when this is a Mac, the stop is one the app falls back
   * from, its heartbeat is fresh and says so, AND the app is running with no deliberate quit standing. The stop is then looked at again
   * after one heartbeat (`look`).
   */
  async expect(d: MainDeps, home: string, reason: EndReason, state: MainStatus): Promise<boolean> {
    this.due = undefined
    // a signed-out stop is the sign-in flow's, which the app does not fall back from: nobody else speaks for it
    if (state.needsYou?.kind === 'dialog' && state.needsYou.dialog === 'login') return false
    if (state.accountUnread) return false // nor from one that could not read the account
    if (!d.macSdk || reason === 'model_changed' || !FALLBACK_REASONS.has(reason) || !appWillFallBack(home, d.wallMs()))
      return false
    if (d.appSpeaks && !(await d.appSpeaks())) return false
    // a start_failed whose note was already sent as a line is not told again either way: only a tell skipped for the app's sake is owed
    if (!(reason === 'start_failed' && state.note)) this.due = { reason, at: d.wallMs() }
    return true
  }

  /** Tells the stop now when the app said it would act, one heartbeat has passed, and nothing shows it did. */
  look(d: MainDeps, home: string) {
    const due = this.due
    if (!due || d.wallMs() - due.at < APP_SPEAKS_WAIT_MS) return
    this.due = undefined
    if (!appFellBack(home, d.wallMs())) d.tell?.({ kind: 'stopped', reason: due.reason })
  }

  clear() {
    this.due = undefined
  }
}
