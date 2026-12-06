import { closeSync, constants, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { processStartTime } from '../proc-identity.ts'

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
export function lockHolder(
  home: string,
  startOf: (pid: number) => string | null = (p) => processStartTime(p),
): LockHolder | null {
  const held = readLock(home)
  return held && held.pid > 1 && startOf(held.pid) === held.start ? held : null
}

export function supportsPhoneMainControl(bridge: { independentOfMain?: boolean; paths?: { home: string } }): boolean {
  return bridge.independentOfMain === true && bridge.paths !== undefined && lockHolder(bridge.paths.home) !== null
}

/**
 * Takes supervisor.lock: refused while another supervisor runs (its pid with the start token it wrote); a dead one's is taken
 * over. Two supervisors taking a stale lock at once both unlink and create, so the lock is read back after: only the one
 * whose pid and token it holds goes on (and each tick checks that again, `holdsLock`).
 */
export function takeLock(home: string, startOf: (pid: number) => string | null = (p) => processStartTime(p)): boolean {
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
export function holdsLock(home: string, startOf: (pid: number) => string | null = (p) => processStartTime(p)): boolean {
  const held = readLock(home)
  return held !== null && held.pid === process.pid && held.start === startOf(process.pid)
}

export function releaseLock(home: string, startOf: (pid: number) => string | null = (p) => processStartTime(p)): void {
  if (holdsLock(home, startOf)) {
    try {
      unlinkSync(join(home, SUPERVISOR_FILES.lock))
    } catch {
      // gone
    }
  }
}
