// Only the app's own launchd helper watches it. A missing app at login, an old file or a quiet agent is never a crash.
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { appManagedDir } from '../app-managed.ts'
import { smallText, writeFileAtomic } from '../fsutil.ts'
import { pidAlive } from '../main-wake.ts'
import { MOVED_AWAY_FILE } from '../moved-away.ts'
import { holdsLock } from './lock.ts'
import { sdkHostDir } from './login-env-file.ts'
import { watchMacExit } from './mac-exit.ts'
import { isMacAppHome } from './mac-main.ts'
import { appProcess } from './main-mac-wiring.ts'
import { runTool } from './proc.ts'
import type { Audit } from './second-owner.ts'

// Darwin WTERMSIG. ILL, TRAP, ABRT, FPE, BUS, SEGV, SYS. In particular never KILL (Force Quit), TERM or a normal exit.
const crash = (status: number) => [4, 5, 6, 8, 10, 11, 12].includes(status & 0x7f)

/** Reserve before asking Launch Services. Keep the last three across helper restarts, including a clock set back. */
export function reopenTimes(status: number, times: number[], now: number): number[] | null {
  if (!crash(status) || !Array.isArray(times) || !times.every(Number.isSafeInteger)) return null
  const recent = times.filter((at) => now - at < 600_000)
  return recent.length < 3 ? [...recent, now] : null
}

function absent(path: string): boolean {
  try {
    lstatSync(path)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

// The apply script leaves its pid behind even on success. A dead holder no longer blocks the next launch.
function inactive(path: string): boolean {
  if (absent(path)) return true
  const pid = Number(smallText(path, 32, true))
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff && !pidAlive(pid)
}

function sameInstall(home: string, userHome: string, app: string) {
  const updates = join(home, 'auto-update')
  return (
    holdsLock(home) &&
    isMacAppHome(home, userHome) &&
    appManagedDir(userHome) !== undefined &&
    absent(join(home, 'run', 'app-quit')) &&
    absent(join(home, MOVED_AWAY_FILE)) &&
    absent(join(dirname(app), '.Talos.app.lock')) &&
    absent(join(updates, 'pending.json')) &&
    absent(join(updates, 'catchup-pending.json')) &&
    inactive(join(updates, 'apply.lock')) &&
    inactive(join(updates, 'swap-guard.pid'))
  )
}

// Only the path actually seen running under this uid. Never open a path supplied by a file, a replacement or a link.
function identity(app: string): string | null {
  const exe = join(app, 'Contents/MacOS/Talos')
  if (realpathSync(exe) !== exe) return null
  const st = lstatSync(exe) // not its change time: macOS notes things on an app that was opened
  return `${st.dev}:${st.ino}`
}

export function appCrashWatch(home: string, userHome: string, audit: Audit) {
  const mark = join(sdkHostDir(home), 'app-watch')
  const history = join(home, 'sdk-host-requests', '.app-reopens')
  const uid = process.getuid?.() ?? -1
  const pidNow = () => {
    if (absent(mark)) return 0
    const pid = Number(smallText(mark, 16, true))
    return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff && pid !== process.pid ? pid : 0
  }
  let seen = 0
  let watching: { exit: NonNullable<ReturnType<typeof watchMacExit>>; app: string; original: string } | null = null
  let busy = false
  let stopped = false

  async function check() {
    if (watching) {
      const { exit, app, original } = watching
      const status = exit.poll()
      if (status === null) return
      exit.close()
      watching = null
      if (!crash(status)) return
      const eligible = () =>
        !stopped && pidNow() === seen && sameInstall(home, userHome, app) && identity(app) === original
      if (!eligible()) return
      const ps = await runTool(['/bin/ps', '-axww', '-o', 'pid=,uid=,comm='], {}, 5_000)
      if (!ps.ok || appProcess(ps.out, uid) || !eligible()) return
      const times = absent(history) ? [] : JSON.parse(smallText(history, 256, true) ?? 'null')
      const next = reopenTimes(status, times, Date.now())
      if (!next) {
        audit('app_reopen_limit')
        return
      }
      writeFileAtomic(history, JSON.stringify(next))
      if (!eligible()) return
      const r = await runTool(['/usr/bin/open', '-g', '-F', app, '--args', '--talos-after-crash'], {})
      audit(r.ok ? 'app_reopen_requested' : 'app_reopen_failed')
      return
    }

    const pid = pidNow()
    if (pid === seen) return
    seen = pid
    if (!pid) return
    const watch = watchMacExit(pid)
    if (!watch) return
    try {
      const ps = await runTool(['/bin/ps', '-ww', '-p', String(pid), '-o', 'pid=,uid=,comm='], {}, 5_000)
      const live = ps.ok ? appProcess(ps.out, uid) : undefined
      if (!live || live.pid !== pid || stopped || pidNow() !== pid) return
      const { app } = live
      if (!app.startsWith(`${join(userHome, 'Applications')}/`) && !app.startsWith('/Applications/')) return
      const original = identity(app)
      if (original) watching = { exit: watch, app, original }
    } finally {
      if (!watching) watch.close()
    }
  }

  return {
    tick() {
      if (busy || stopped) return
      busy = true
      void check()
        .catch(() => audit('app_watch_failed'))
        .finally(() => {
          busy = false
        })
    },
    close() {
      stopped = true
      watching?.exit.close()
      watching = null
    },
  }
}
