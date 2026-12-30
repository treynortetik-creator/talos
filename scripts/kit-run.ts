// Runs one kit shell script the way a new owner's machine would, and always cleans up after it.
// A script that hangs often has grandchildren (a `sleep &`, a fake server) that keep the output pipes open. Killing only bash then
// leaves them running and the pipes never close, so the runner would wait forever and report nothing. So the script runs in its own
// process group, a timeout kills the whole group, and the result is read from 'exit' with whatever output arrived by then.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The kit scripts the kit lane (scripts/kit-tests.test.ts) must run and pass: every test-*.sh, and self-test.sh, the kit's own
 * install-then-check gate. self-test.sh is listed by name, not found by the folder scan, so deleting or renaming it fails the lane
 * (bash cannot open it) instead of quietly dropping it.
 */
export const LANE_REQUIRED_EXTRA = ['self-test.sh']

export function kitLaneScripts(kitScriptsDir: string): string[] {
  const tests = readdirSync(kitScriptsDir).filter((f) => /^test-.*\.sh$/.test(f))
  return [...new Set([...LANE_REQUIRED_EXTRA, ...tests])].sort()
}

export type RunResult = { code: number | null; out: string; timedOut: boolean }

export type RunOptions = {
  cwd: string
  timeoutMs: number
  /** Builds the environment from the temp HOME and TMPDIR made for this one run. */
  env: (home: string, tmp: string) => Record<string, string>
}

export function runScript(script: string, opts: RunOptions): Promise<RunResult> {
  // Every path a script is handed (HOME, TMPDIR) goes through a symlink, as on macOS where /tmp and /var are links into /private:
  // a script that compares such a path with a resolved one (pwd -P, realpath) fails here the way it fails on a Mac.
  // /tmp, short on purpose: unix socket paths have a length limit
  const real = mkdtempSync(join('/tmp', 'kt-'))
  const base = `${real}-via-link`
  symlinkSync(real, base)
  const finish = () => {
    try {
      unlinkSync(base)
    } catch {
      // already gone
    }
    rmSync(real, { recursive: true, force: true })
  }
  return new Promise((resolve, reject) => {
    try {
      const home = join(base, 'home')
      const tmp = join(base, 't')
      mkdirSync(home)
      mkdirSync(tmp)
      const child = spawn('bash', [script], {
        cwd: opts.cwd,
        env: opts.env(home, tmp),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      const pid = child.pid
      let out = ''
      let timedOut = false
      const collect = (d: Buffer) => {
        out += d
      }
      child.stdout.on('data', collect)
      child.stderr.on('data', collect)
      const killGroup = () => {
        if (pid === undefined) return
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          // the group is already gone
        }
      }
      const timer = setTimeout(() => {
        timedOut = true
        killGroup()
      }, opts.timeoutMs)
      child.on('error', (e) => {
        clearTimeout(timer)
        killGroup()
        finish()
        reject(e)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        // Anything the script left running in its group goes too, finished or not.
        killGroup()
        finish()
        if (timedOut)
          out += `\n[kit-run: killed after ${opts.timeoutMs} ms; the script and everything it started were stopped]\n`
        resolve({ code, out, timedOut })
      })
    } catch (e) {
      finish()
      reject(e)
    }
  })
}

/** The "skip ..." lines a kit test prints (it skips what the machine cannot run), trimmed. */
export function skipLines(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^skip\b/i.test(l))
}

/**
 * What a failing kit script shows: every FAIL line with the detail lines under it (indented), then the last 40 lines. The tail alone
 * lost the FAIL lines of a long script, which scroll off long before the end.
 */
export function failureReport(out: string, tail = 40): string {
  const lines = out.split('\n')
  const from = Math.max(0, lines.length - tail)
  const head: string[] = []
  for (let i = 0; i < from; i++) {
    if (!/^\s*FAIL\b/.test(lines[i] ?? '')) continue
    head.push(lines[i] ?? '')
    // the lines under it that say why, indented 7 or more (self-test.sh's `        | ` lines: why upgrade.sh exited, say)
    while (i + 1 < from && /^ {7,}\S/.test(lines[i + 1] ?? '')) head.push(lines[++i] ?? '')
  }
  return [
    ...head,
    ...(head.length ? ['  ... (FAIL lines above, last 40 lines below)'] : []),
    ...lines.slice(from),
  ].join('\n')
}
