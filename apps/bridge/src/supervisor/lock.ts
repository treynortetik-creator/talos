import { closeSync, constants, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { processStartTime, sameStart } from '../proc-identity.ts'

export const SUPERVISOR_FILES = {
  config: 'supervisor.json',
  status: 'supervisor-status.json',
  log: 'supervisor.log',
  lock: 'supervisor.lock',
  control: 'supervisor-control',
  /** The owner stopped Main: no start at the next supervisor start, until their `start`. */
  stopped: 'supervisor-stopped',
  tmuxConf: 'tmux.conf',
  launchDir: 'launch',
} as const

type LockHolder = { pid: number; start: string }

/**
 * Reads start times, this process's own only once: it never changes while the process runs, and on a Mac every read starts `ps`
 * (the supervisor's loop asks each second). A read that failed is not kept, and any other pid is asked about each time: it can be
 * another process by now.
 */
function startTimes(read: (pid: number) => string | null = (p) => processStartTime(p)) {
  let own: string | null = null
  return (pid: number): string | null => {
    if (pid !== process.pid) return read(pid)
    own ??= read(pid)
    return own
  }
}
const startTime = startTimes()

/** What the lock file says: the holder, `none` (no file: definite), or `unknown` (unreadable or torn: say nothing, look again). */
function readLockState(home: string): LockHolder | 'none' | 'unknown' {
  try {
    const held = JSON.parse(readFileSync(join(home, SUPERVISOR_FILES.lock), 'utf8')) as {
      pid?: unknown
      start?: unknown
    }
    return typeof held.pid === 'number' && typeof held.start === 'string'
      ? { pid: held.pid, start: held.start }
      : 'unknown'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unknown'
  }
}

function readLock(home: string): LockHolder | null {
  try {
    const held = JSON.parse(readFileSync(join(home, SUPERVISOR_FILES.lock), 'utf8')) as {
      pid?: unknown
      start?: unknown
    }
    return typeof held.pid === 'number' && typeof held.start === 'string' ? { pid: held.pid, start: held.start } : null
  } catch {
    return null
  }
}

/** The supervisor that holds the lock, when it is still that process; null when none runs. */
export function lockHolder(home: string, startOf: (pid: number) => string | null = startTime): LockHolder | null {
  const held = readLock(home)
  return held && held.pid > 1 && sameStart(held.start, startOf(held.pid)) ? held : null
}

export function supportsPhoneMainControl(bridge: { independentOfMain?: boolean; paths?: { home: string } }): boolean {
  return bridge.independentOfMain === true && bridge.paths !== undefined && lockHolder(bridge.paths.home) !== null
}

/**
 * Takes supervisor.lock: refused while another supervisor runs (its pid with the start token it wrote); a dead one's is taken
 * over. Two supervisors taking a stale lock at once both unlink and create, so the lock is read back after: only the one
 * whose pid and token it holds goes on (and each tick checks that again, `holdsLock`).
 */
export function takeLock(home: string, startOf: (pid: number) => string | null = startTime): boolean {
  const path = join(home, SUPERVISOR_FILES.lock)
  const mine = startOf(process.pid)
  if (mine === null) return false // a lock nobody could check would read as stale to everyone
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, start: mine }))
      } finally {
        closeSync(fd)
      }
      return holdsLock(home, startOf)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false
    }
    if (lockHolder(home, startOf)) return false
    try {
      unlinkSync(path)
    } catch {
      // another supervisor took it over first: the create above fails again, and its lock is read
    }
  }
  return false
}

/** The lock still names this process (a supervisor that lost a takeover race finds out here and steps back). */
export function holdsLock(home: string, startOf: (pid: number) => string | null = startTime): boolean {
  const held = readLock(home)
  return held !== null && held.pid === process.pid && sameStart(held.start, startOf(process.pid))
}

/**
 * Whether this process still holds the lock, in three answers (#1747). `mine`: the lock names this pid and its start token. `other`:
 * proven not ours (no lock file, another pid, or this pid with a different token that was read fine). `unknown`: the check itself
 * failed (the start-time probe, `ps`, gave nothing, or the file could not be read): that proves nothing, so it is never "lost".
 */
export type LockState = 'mine' | 'other' | 'unknown'
export function lockState(home: string, startOf: (pid: number) => string | null = startTime): LockState {
  const held = readLockState(home)
  if (held === 'none') return 'other'
  if (held === 'unknown') return 'unknown'
  if (held.pid !== process.pid) return 'other'
  const now = startOf(process.pid)
  if (now === null) return 'unknown'
  return sameStart(held.start, now) ? 'mine' : 'other'
}

/** The lock is not proven lost: `mine` or `unknown` (a failed probe). For a check that must not give up Main on one bad `ps`. */
export function lockNotLost(home: string, startOf?: (pid: number) => string | null): boolean {
  return lockState(home, startOf) !== 'other'
}

/**
 * The tick's lock check (#1747): lost only when the lock is proven another's (`other`: a real takeover rewrites or removes the file,
 * and that reads at once without any `ps`). An `unknown` answer (a failed `ps`, a torn read) never quits: the lock is kept and looked at
 * again next tick, however long `ps` stays down (a quit on a long outage is the very restart this guards against). A streak of unknown
 * answers is audited once when it starts and once when it ends, never per tick.
 */
export function lockWatch(
  home: string,
  startOf?: (pid: number) => string | null,
  audit: (event: string, fields?: Record<string, string>) => void = () => {},
): () => boolean {
  let unknown = 0
  return () => {
    const s = lockState(home, startOf)
    if (s === 'unknown') {
      if (unknown++ === 0) audit('lock_check_unknown')
    } else if (unknown > 0) {
      audit('lock_check_recovered', { ticks: String(unknown) })
      unknown = 0
    }
    return s === 'other'
  }
}

/** At start: the lock read back again, waiting out an `unknown` answer (up to `tries` looks, `gapMs` apart) rather than reading it as lost. */
export async function lockHeldAtStart(
  home: string,
  startOf: ((pid: number) => string | null) | undefined,
  sleep: (ms: number) => Promise<void>,
  tries = 10,
  gapMs = 500,
): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const s = lockState(home, startOf)
    if (s !== 'unknown') return s === 'mine'
    await sleep(gapMs)
  }
  return true // never proven lost: takeLock had just proven it ours
}

export function releaseLock(home: string, startOf: (pid: number) => string | null = startTime): void {
  if (holdsLock(home, startOf)) {
    try {
      unlinkSync(join(home, SUPERVISOR_FILES.lock))
    } catch {
      // gone
    }
  }
}
