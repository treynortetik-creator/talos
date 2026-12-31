// What a supervise does on a Talos home it does not own, and where it writes its audit lines. Kept out of cli.ts (size cap).
import { appendFileSync } from 'node:fs'
import type { CliIO } from '../cli-main.ts'
import { rotateLog } from '../log.ts'

export type Audit = (event: string, fields?: Record<string, string>) => void

/** The supervisor's audit line writer (one JSON line per event in `logPath`, mode 600; a full disk must not stop supervision). */
export function auditTo(logPath: string): Audit {
  return (event, fields = {}) => {
    try {
      rotateLog(logPath)
      appendFileSync(logPath, `${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`, { mode: 0o600 })
    } catch {
      // a full disk must not stop supervision
    }
  }
}

/** The first line of every run: who started it, before any refusal, so "never ran" and "ran and stepped aside" differ in the log. */
export function auditInvoked(audit: Audit): void {
  audit('supervise_invoked', {
    pid: String(process.pid),
    ppid: String(process.ppid),
    app: process.env.TALOS_SUPERVISE_APP === '1' ? 'yes' : 'no',
  })
}

/**
 * The lock is taken: the one that holds it owns this home. Exit 0 on purpose: a LaunchAgent with KeepAlive SuccessfulExit=false
 * restarts a failure, and a second copy refused with a failure status would be started again and again. A lock nobody could check
 * (`holder` is null: the process start time is unreadable) is a failure, not an owner.
 */
export function refusedSecond(io: CliIO, audit: Audit, holder: { pid: number } | null): number {
  if (!holder) {
    io.err('talos-app supervise: could not take supervisor.lock (the process start time could not be read)')
    return 1
  }
  audit('another_supervisor_running', { pid: String(process.pid), holder: String(holder.pid) })
  io.err('talos-app supervise: another supervisor already runs for this Talos home; leaving it as the owner')
  return 0
}

/**
 * The settings do not read (a bad main.runtime, a missing agent folder). On a Mac the supervisor is a LaunchAgent whose KeepAlive
 * (SuccessfulExit=false) restarts any failure every throttle interval, forever, on a file that has not changed. So there it writes an
 * audit line and exits 0: left stopped until the app's next install (which kickstarts a loaded helper that has no process) or the
 * owner's own. Elsewhere it stays a failure: systemd's Restart=on-failure retries, and picks the file up once it is fixed.
 */
export function refusedSettings(io: CliIO, audit: Audit, error: string, mac: boolean): number {
  io.err(`talos-app supervise: ${error}`)
  if (!mac) return 1
  audit('settings_unreadable', { error })
  return 0
}

/**
 * A helper the Mac app installed (its plist's mark) whose home is no longer the app's: the app's home moved. Exit 0 with one audit line
 * and no Main, no tmux, no lock: on its old home it would take the Linux path and start a second Main beside the app's pane (or fail
 * and be restarted every 10 s). The app's next install moves the helper to the new home.
 */
export function refusedMoved(io: CliIO, audit: Audit, home: string): number {
  audit('app_home_moved', { home })
  io.err(
    `talos-app supervise: ${home} is no longer the Mac app's Talos home; this helper stops (the app's next install moves it)`,
  )
  return 0
}
