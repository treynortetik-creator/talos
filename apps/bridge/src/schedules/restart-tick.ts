// Restart scheduler (#2039): bring the Chronos tick back through launchd (a Mac) or the systemd user timer (Linux), as the owner's
// signed `schedule.control{restart_scheduler}`. The two tools run behind `ToolRun`, so tests never touch a real launchctl or systemctl.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import type { Host } from '@talos-app/protocol'

export const TICK_LABEL = 'io.github.chronos.tick'
export const TIMER_UNIT = 'chronos-tick.timer'
export const TICK_UNIT = 'chronos-tick.service'
// Each tool call is short (kickstart, enable and `start --no-block` return at once), so a hang is a real fault; the three of them
// on a Mac fit inside what the app waits for a restart (RESTART_SCHEDULER_ANSWER_MS).
export const TOOL_DEADLINE_MS = 6_000
/** The most tool calls one restart makes (a Mac: kickstart, bootstrap, kickstart). */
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
    child.stdout.on('data', (b: Buffer) => {
      out += b.toString()
    })
    child.stderr.on('data', (b: Buffer) => {
      err += b.toString()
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

/**
 * Mac: `launchctl kickstart -k` (starts a loaded tick again); a tick that is not loaded is bootstrapped from its plist first.
 * Linux: enable and start the timer, then queue the tick once so it checks in now. The unit is `Type=oneshot`, so a plain `start` would wait out the whole tick: `--no-block` returns at once.
 * Anything else: say so.
 */
export async function restartTick(o: { host: Host; uid: number; home: string; run?: ToolRun }): Promise<RestartResult> {
  const run = o.run ?? runTool
  if (o.host === 'mac') {
    const target = `gui/${o.uid}/${TICK_LABEL}`
    let r = await run('launchctl', ['kickstart', '-k', target])
    // Only a tick that launchd does not know (113 "Could not find service", 3 "No such process") is bootstrapped; any other
    // failure is the answer, not "already loaded" from a second try.
    const notLoaded = (x: ToolResult) =>
      x.status === 113 ||
      x.status === 3 ||
      /could not find service|no such process|not (found|loaded)/i.test(x.stderr + x.stdout)
    if (r.status !== 0 && notLoaded(r)) {
      const plist = join(o.home, 'Library', 'LaunchAgents', `${TICK_LABEL}.plist`)
      const b = await run('launchctl', ['bootstrap', `gui/${o.uid}`, plist])
      if (b.status !== 0)
        return {
          ok: false,
          text: `launchd would not load the scheduler: ${oneLine(b.stderr || b.stdout) || 'no reason given'}.`,
        }
      r = await run('launchctl', ['kickstart', '-k', target])
    }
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
