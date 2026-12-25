// Restart scheduler (#2039): bring the Chronos tick back through launchd (a Mac) or the systemd user timer (Linux), as the owner's
// signed `schedule.control{restart_scheduler}`. The two tools run behind `ToolRun`, so tests never touch a real launchctl or systemctl.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { Host } from '@talos-app/protocol'
import { notOwnHome } from '../own-home.ts'
import { testRootOf } from './test-root.ts'

export const TICK_LABEL = 'io.github.chronos.tick'
export const TIMER_UNIT = 'chronos-tick.timer'
export const TICK_UNIT = 'chronos-tick.service'
// Each tool call is short (kickstart, enable and `start --no-block` return at once), so a hang is a real fault; the three of them
// on a Mac fit inside what the app waits for a restart (RESTART_SCHEDULER_ANSWER_MS).
export const TOOL_DEADLINE_MS = 6_000
/** The most tool calls one restart makes (a Mac: kickstart, bootstrap, print). */
export const MAX_RESTART_STEPS = 3

export type ToolResult = { status: number | null; stdout: string; stderr: string }
/** Run one program with arguments; never rejects (a program that will not start is `status: null`). */
export type ToolRun = (cmd: string, args: string[]) => Promise<ToolResult>

export const runTool: ToolRun = (cmd, args) =>
  new Promise((resolve) => {
    let out = ''
    let err = ''
    let done = false
    const finish = (r: ToolResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(r)
    }
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ status: null, stdout: out, stderr: `${err}timed out` })
    }, TOOL_DEADLINE_MS)
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      out += d
    })
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      err += d
    })
    child.on('error', (e) => finish({ status: null, stdout: out, stderr: e.message }))
    child.on('close', (status) => finish({ status, stdout: out, stderr: err }))
  })

const oneLine = (s: string) =>
  s
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .trim()
    .slice(0, 140)

/** `systemctl --user` with no user bus (WSL without systemd, a container) prints "Failed to connect to ... bus ..." and exits 1. */
const noUserBus = (x: ToolResult) => /failed to connect to .*bus/i.test(x.stderr + x.stdout)
const NO_SESSION_TEXT =
  "There is no systemd user session on this computer, so the scheduler can't run. On WSL, put systemd=true under [boot] in /etc/wsl.conf and run wsl --shutdown in Windows; on a server, run loginctl enable-linger for your user. Then restart it again."

export type RestartResult = { ok: boolean; text: string }

export const NOT_OWN_HOME_TEXT =
  "Talos won't restart the scheduler here: this bridge's home folder is not your own, so the scheduler it names isn't yours."

export { notOwnHome }

/** launchd answered that it has no such service: 113 "Could not find service", 3 "No such process". Any other failure is not that. */
export const launchdDoesNotKnow = (x: ToolResult): boolean =>
  x.status === 113 ||
  x.status === 3 ||
  /could not find service|no such process|not (found|loaded)/i.test(x.stderr + x.stdout)

/** Two tool calls: load the tick from its plist, then ask launchd whether it lists it. */
async function bootstrapTick(run: ToolRun, uid: number, home: string): Promise<RestartResult> {
  const plist = join(home, 'Library', 'LaunchAgents', `${TICK_LABEL}.plist`)
  const b = await run('launchctl', ['bootstrap', `gui/${uid}`, plist])
  // a failed bootstrap still asks: another restart (or install.sh) may have loaded it in between (5 or 37 "already loaded")
  const p = await run('launchctl', ['print', `gui/${uid}/${TICK_LABEL}`])
  if (b.status !== 0 && p.status === 0) return { ok: true, text: 'Restarted. The scheduler is checking in again.' }
  if (b.status !== 0)
    return {
      ok: false,
      text: `launchd would not load the scheduler: ${oneLine(b.stderr || b.stdout) || 'no reason given'}.`,
    }
  if (p.status !== 0)
    return {
      ok: false,
      text: `launchd loaded the scheduler but does not list it: ${oneLine(p.stderr || p.stdout) || 'no reason given'}.`,
    }
  return { ok: true, text: 'Restarted. The scheduler is checking in again.' }
}

/**
 * Mac, after the installer brought the scheduler up to date: a tick launchd lists was loaded by it and is left alone (a `kickstart -k`
 * would kill the pass its RunAtLoad just started). The installer never loads one that was not loaded before, so that one is loaded here.
 */
export async function loadTick(o: { uid: number; home: string; run?: ToolRun }): Promise<RestartResult> {
  if (!o.run && notOwnHome(o.home)) return { ok: false, text: NOT_OWN_HOME_TEXT }
  const run = o.run ?? runTool
  const p = await run('launchctl', ['print', `gui/${o.uid}/${TICK_LABEL}`])
  if (p.status === 0) return { ok: true, text: 'The scheduler is loaded.' }
  if (launchdDoesNotKnow(p)) return bootstrapTick(run, o.uid, o.home)
  return {
    ok: false,
    text: `launchd did not say whether the scheduler is loaded: ${oneLine(p.stderr || p.stdout) || 'no reason given'}.`,
  }
}

/**
 * Mac: one look at the jobs now. Without `-k`, so a look that is running is left to finish (launchd then starts no second one). A tick
 * launchd does not have stays that way: Restart scheduler is for that. Null: refused, this is a test or not this user's own home.
 */
export async function startLook(o: { uid: number; home: string; run?: ToolRun }): Promise<ToolResult | null> {
  if (!o.run && notOwnHome(o.home)) return null
  if (!o.run && testRootOf(undefined) !== undefined) return null
  const run = o.run ?? runTool
  return run('launchctl', ['kickstart', `gui/${o.uid}/${TICK_LABEL}`])
}

/**
 * Mac: `launchctl kickstart -k` (starts a loaded tick again); a tick that is not loaded is bootstrapped from its plist instead. The
 * plist has RunAtLoad, so the bootstrap starts a tick itself: a second `kickstart -k` would kill it and outlive the deadline (#2077),
 * so the answer is what a read-only `launchctl print` says (launchd lists the tick).
 * Linux: enable and start the timer, then queue the tick once so it checks in now. The unit is `Type=oneshot`, so a plain `start` would wait out the whole tick: `--no-block` returns at once.
 * Anything else: say so.
 */
export async function restartTick(o: {
  host: Host
  uid: number
  home: string
  /** A test's own tools: never refused (it runs no real program). */
  run?: ToolRun
  /** Tests only: stands in for the real tools, guard and all, so the guard is proved without ever running launchctl or systemctl. */
  realTools?: ToolRun
}): Promise<RestartResult> {
  // the real launchctl or systemctl only for this user's own home: a test's pretend HOME never reaches a real login session
  if (!o.run && notOwnHome(o.home)) return { ok: false, text: NOT_OWN_HOME_TEXT }
  const run = o.run ?? o.realTools ?? runTool
  if (o.host === 'mac') {
    const target = `gui/${o.uid}/${TICK_LABEL}`
    const r = await run('launchctl', ['kickstart', '-k', target])
    if (r.status !== 0 && launchdDoesNotKnow(r)) return bootstrapTick(run, o.uid, o.home)
    if (r.status !== 0)
      return {
        ok: false,
        text: `launchd would not start the scheduler: ${oneLine(r.stderr || r.stdout) || 'no reason given'}.`,
      }
    return { ok: true, text: 'Restarted. The scheduler is checking in again.' }
  }
  if (o.host === 'linux') {
    const e = await run('systemctl', ['--user', 'enable', '--now', TIMER_UNIT])
    if (e.status !== 0 && noUserBus(e)) return { ok: false, text: NO_SESSION_TEXT }
    if (e.status !== 0)
      return {
        ok: false,
        text: `systemd would not turn the scheduler on: ${oneLine(e.stderr || e.stdout) || 'no reason given'}.`,
      }
    const s = await run('systemctl', ['--user', 'start', '--no-block', TICK_UNIT])
    if (s.status !== 0 && noUserBus(s)) return { ok: false, text: NO_SESSION_TEXT }
    if (s.status !== 0)
      return {
        ok: false,
        text: `systemd would not start the scheduler: ${oneLine(s.stderr || s.stdout) || 'no reason given'}.`,
      }
    return { ok: true, text: 'Restarted. The scheduler is checking in again.' }
  }
  return {
    ok: false,
    text: "Talos can't restart the scheduler on a Windows PC. Run Talos Setup again; it repairs the scheduler.",
  }
}
