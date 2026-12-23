// A test run must leave no process behind: when it ends, the run's own processes that name its folder (orphaned, or below the
// runner) are printed and fail the run; one that is someone else's, or only has a similar path, is printed or ignored and does not.
// Nothing is signalled (run-tmp.ts).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { killPid, startedPid } from '../src/pid-guard.ts'
import { startRunTmp } from '../src/run-tmp.ts'

const tmpBefore = process.env.TMPDIR
const pathBefore = process.env.PATH
let outer = ''
const kept: number[] = []
/** Records stand-in pids for the end of the test; gives them back. A pid that is not a started process's is a plain failure. */
const keep = (...pids: number[]) => {
  kept.push(...pids.map((pid) => startedPid(pid, 'a stand-in')))
  return pids
}
/** Stops the stand-ins this test recorded, and no others (never pid 0 or below: that is the runner's own group). */
function stopKept() {
  for (const pid of kept.splice(0)) {
    try {
      killPid(pid, 'SIGKILL')
    } catch {
      // already stopped
    }
  }
}

beforeEach(() => {
  outer = mkdtempSync(join(tmpdir(), 'leftovers-outer-'))
})
afterEach(() => {
  vi.restoreAllMocks()
  process.env.PATH = pathBefore
  if (tmpBefore === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = tmpBefore
  stopKept()
  rmSync(outer, { recursive: true, force: true })
})

// a stand-in ends by itself after ten minutes (3,000 turns), whatever happens to the test
const LOOP = 'n=0; while [ $n -lt 3000 ]; do sleep 0.2; n=$((n + 1)); done'

/** A child of the test process (so below the runner) with `path` in its command line. */
function child(path: string): number {
  const c = spawn('sh', ['-c', LOOP, 'sh', path], { detached: true, stdio: 'ignore' })
  c.on('error', () => {}) // a failed start is the plain error below, not an unhandled event
  c.unref()
  return keep(startedPid(c.pid, 'a child stand-in'))[0]
}

/** Whether `pid` still runs (a stopped child waiting to be reaped is not running). */
function running(pid: number): boolean {
  const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  return stat !== '' && !stat.startsWith('Z')
}

/** A run folder under `outer`, as startRunTmp makes it, with a short grace for its leftovers (the default is 10 s). */
function startRun(graceMs = 100) {
  process.env.TMPDIR = outer
  return startRunTmp('leftovers-run-', { graceMs })
}

const quiet = () => vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

describe("the run's own processes", () => {
  it('a child of the runner is printed and fails the run, and is not signalled', () => {
    const run = startRun()
    const pid = child(join(run.dir, 'gate.go'))
    const err = quiet()
    expect(running(pid)).toBe(true)

    let message = ''
    try {
      run.end()
    } catch (e) {
      message = String(e)
    }
    // the folder is `<run>`, so the part of the line that names the test is what is left after the cut
    expect(message).toMatch(new RegExp(`left running by this test run.*pid ${pid} sh -c.*sh <run>/gate\\.go`))
    expect(message.split(run.dir)).toHaveLength(2) // the folder is named once, in the head of the message

    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain(
      `left running by this test run: pid ${pid} sh -c`,
    )
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('sh <run>/gate.go')
    expect(running(pid)).toBe(true) // it is named, never stopped
    expect(existsSync(run.dir)).toBe(false) // the folder is still removed
    expect(process.env.TMPDIR).toBe(outer) // and the run's TMPDIR is given back
  })
})
