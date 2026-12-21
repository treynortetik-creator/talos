import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { t } from './time-factor.ts'

/** The part of a ChildProcess these waits need: Node sets exitCode or signalCode the moment the child has exited. */
export type ChildLike = {
  exitCode: number | null
  signalCode: NodeJS.Signals | string | null
  kill(signal?: NodeJS.Signals | number): boolean
}

const exited = (c: ChildLike): boolean => c.exitCode !== null || c.signalCode !== null

/**
 * Resolves when the child process object has exited (its exitCode or signalCode is set), polling every 25 ms, for at most `ms`
 * (t(10_000) by default). A child that has not exited by then gets SIGKILL through the child object, which Node only delivers
 * to a process it has not yet reaped, and 2 more seconds. Never signals a bare pid number: Node reaps a child at once, and a
 * pid can be handed to another process of ours within seconds. A child that has already exited is never signalled, and is not
 * waited for. Returns whether it has exited.
 *
 * The MCP SDK's close() ends stdin, signals, and SIGKILLs without waiting for the exit: whoever then removes the folder the
 * process writes into must wait here first, or the removal races its last write (ENOTEMPTY).
 */
export async function waitForChildGone(child: ChildLike, ms: number = t(10_000)): Promise<boolean> {
  const until = async (limit: number) => {
    for (const end = Date.now() + limit; Date.now() < end; ) {
      if (exited(child)) return true
      await new Promise((r) => setTimeout(r, 25))
    }
    return exited(child)
  }
  if (await until(ms)) return true
  if (!exited(child)) child.kill('SIGKILL') // still running: this object is the process, not a recycled number
  return until(2000)
}

/**
 * Waits, for at most `ms`, until nothing answers to `pid` any more. It only looks: it never sends a signal, because a bare pid
 * may belong to another process by now. For a caller that has no child object to wait on. Returns whether it is gone.
 */
export async function waitForPidToVanish(pid: number, ms: number = t(10_000)): Promise<boolean> {
  const alive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM'
    }
  }
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (!alive()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !alive()
}

/**
 * What `ps` says about `pid`: its state letters ("S", "Z+", ...), '' when no such process exists (ps exits 1 and prints nothing,
 * on Linux and macOS alike), or null when ps itself failed (could not start, e.g. EAGAIN under load, or any other exit): unknown,
 * never read as gone.
 */
function psState(pid: number): string | null {
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })
  if (r.error) return null
  if (r.status === 0) return r.stdout.trim()
  if (r.status === 1 && r.stdout.trim() === '') return ''
  return null
}

/**
 * Waits, for at most `ms` (t(10_000) by default), until `pid` is dead: gone, or a zombie (state Z). A killed child stays a zombie
 * until its parent (init, or a subreaper) reaps it, and kill(pid, 0) SUCCEEDS on a zombie, so "was it killed?" cannot be asked
 * with kill(pid, 0) on a loaded machine. Only looks (ps), never signals. Returns whether it is dead.
 */
export async function waitForDead(pid: number, ms: number = t(10_000)): Promise<boolean> {
  const dead = () => {
    const s = psState(pid)
    return s !== null && (s === '' || s.startsWith('Z'))
  }
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (dead()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return dead()
}

/**
 * The pid in `file`: a positive whole number, else it throws an Error that names the file and what it held (missing, empty,
 * or not a number). A shell makes a pid file before it writes the number, so a file that exists can still be empty: read as a
 * number that is 0, and process.kill(0, 0) signals our own group and never throws, so "the process is gone" never comes true.
 */
export function readPid(file: string): number {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    throw new Error(`pid file ${file} cannot be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`)
  }
  const s = raw.trim()
  if (!/^\d+$/.test(s) || Number(s) < 1 || !Number.isSafeInteger(Number(s)))
    throw new Error(
      `pid file ${file} holds ${s === '' ? 'nothing (empty)' : `${JSON.stringify(raw.slice(0, 40))}, not a pid`}`,
    )
  return Number(s)
}

/**
 * Polls (every 25 ms) until `file` holds a positive whole number and returns it. At the time-out (t(10_000) by default) it
 * throws an Error that names the file, `what` it was waiting for and the last thing it saw.
 */
export async function waitForPid(file: string, ms: number = t(10_000), what = 'a pid'): Promise<number> {
  let last = ''
  for (const end = Date.now() + ms; ; ) {
    try {
      return readPid(file)
    } catch (e) {
      last = (e as Error).message
    }
    if (Date.now() >= end) break
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`timed out after ${ms} ms waiting for ${what}: ${last}`)
}
