// The join lock (`<home>/join.lock`): one join at a time, shared by join, --undo, --discard-unfinished and rotate. No key is read or
// written here. The file holds `<pid>.<token> with an optional space and process start time`; see `takeLock` for who may take it over and how.
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, linkSync, lstatSync, openSync, readFileSync, readlinkSync, renameSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { BridgePaths } from './config.ts'
import { ensureDir, mtimeMs, removeFile } from './fsutil.ts'
import { ensureKeyDirAt } from './keys.ts'
import { joinLockStartTime } from './proc-identity.ts'

const LOCK_STALE_MS = 5 * 60_000

export type Lock = { release: () => void; held: () => boolean }

/** True only when the process is certainly gone (`kill(pid, 0)` says ESRCH). Alive, not ours to signal (EPERM), or no pid at all: false. */
function pidIsGone(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * What a lock or gate record says about its holder. `gone`: the pid is dead, or the recorded start time proves it was reused.
 * `live`: the start time matches, or cannot be read or compared (no proof either way). `bare`: a live pid with no start time
 * recorded. `unnamed`: no pid at all.
 */
function holderOf(text: string): 'gone' | 'live' | 'bare' | 'unnamed' {
  const pid = Number(text.split('.')[0])
  if (!Number.isInteger(pid) || pid <= 0) return 'unnamed'
  if (pidIsGone(pid)) return 'gone'
  const match = /^\d+\.[0-9a-f]{16}(?: (linux:[a-f0-9]{12}:\d+)|:v2 (utc:\d+))\n$/.exec(text)
  const recorded = match?.[1] ?? match?.[2]
  if (!recorded) return 'bare'
  const current = joinLockStartTime(pid)
  return current && recorded.split(':')[0] === current.split(':')[0] && recorded !== current ? 'gone' : 'live'
}

/** What is at a gate or claim path: its text, where a link points, '' when it cannot be read, undefined when nothing is there. */
function recordAt(file: string): string | undefined {
  try {
    if (lstatSync(file).isSymbolicLink()) return `link:${readlinkSync(file)}`
    return readFileSync(file, 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : ''
  }
}

/** Whether the gate or claim at `file`, reading `text`, was left behind: a link, a holder that is gone, or no way to tell and old. */
function isLeftover(file: string, text: string): boolean {
  if (text.startsWith('link:')) return true
  const by = holderOf(text)
  return by === 'gone' || (by !== 'live' && Date.now() - mtimeMs(file) > LOCK_STALE_MS)
}

/**
 * Removes `file` only if it still reads `seen`: it is moved aside first and checked there, so a record that came in since the
 * last look is put back, not deleted. The gate and the claims already keep others out; this is for a process they cannot
 * bind (an older build, or a taker whose start time could not be read).
 */
function takeAway(file: string, seen: string, readAt: (f: string) => string | undefined): boolean {
  const aside = `${file}.${randomBytes(8).toString('hex')}.tmp`
  try {
    renameSync(file, aside)
  } catch {
    return false
  }
  try {
    if (readAt(aside) === seen) return true
    linkSync(aside, file)
  } catch {
    // someone newer is already there
  } finally {
    removeFile(aside)
  }
  return false
}

/**
 * One join at a time. The lock file holds `<pid>.<token> with an optional space and process start time`: the owner checks the token is still its own before every risky step, and
 * releases only its own. Null when another join holds it:
 * - a holder whose pid is alive (or of another user, EPERM) is taken over only when its recorded start time proves that the pid was reused;
 * - a lock whose pid is gone (SIGKILL) is taken over at once, and one that names no pid after five minutes;
 * - a takeover is done under a gate file, one taker at a time: the taker judges the lock again inside the gate (the gate file is `join-keys/join.lock.takeover`; a folder there is refused with a sentence), removes it and makes its
 *   own with an exclusive create (a taker that finds the lock or its gate changed gives way);
 * - the lock and the gate are linked into place with the token already in them, so neither is ever read empty;
 * - a leftover gate is cleared when its holder is gone (dead pid, or reused by its start time); with no start time or no pid to
 *   judge by, after five minutes. A gate with the start time of a live process is never cleared on age;
 * - clearing is itself done under a claim, `join.lock.takeover.<hash of the leftover record>`: only the claim's holder may remove
 *   that one record, so a clearer that stalls after judging cannot remove the gate a later taker made. A claim left by a dead
 *   clearer is cleared the same way, under a claim on it.
 */
export function takeLock(p: BridgePaths): Lock | null {
  const path = join(p.home, 'join.lock')
  const gate = join(p.bridgeKeyJoinDir, 'join.lock.takeover') // inside join-keys/, which the guards and the sandbox deny whole
  ensureDir(p.home)
  const start = joinLockStartTime(process.pid)
  // Older readers compare any ps text in the original slot. Give UTC records a distinct format.
  const suffix = start?.startsWith('utc:') ? `:v2 ${start}` : start ? ` ${start}` : ''
  const token = `${process.pid}.${randomBytes(8).toString('hex')}${suffix}\n`
  const read = (f = path) => {
    try {
      return readFileSync(f, 'utf8')
    } catch {
      return undefined
    }
  }
  const mine = (): Lock => ({
    held: () => read() === token,
    release: () => (read() === token ? removeFile(path) : undefined),
  })
  /** Creates `file` already holding our token (written aside, then linked into place). False when something is there. */
  const publish = (file: string): boolean => {
    const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const fd = openSync(tmp, 'wx', 0o600)
      try {
        writeSync(fd, token)
      } finally {
        closeSync(fd)
      }
      linkSync(tmp, file) // fails when `file` exists: an exclusive create
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      return false
    } finally {
      removeFile(tmp)
    }
  }
  /** An exclusive create: our lock, null when it was not ours after all, or 'exists'. */
  const create = (): Lock | null | 'exists' => {
    if (!publish(path)) return 'exists'
    return read() === token ? mine() : null
  }
  /** Removes `file` if it is a leftover gate or claim, as the one process holding the claim on that record. True when it did. */
  const clearLeftover = (file: string): boolean => {
    const seen = recordAt(file)
    if (seen === undefined || !isLeftover(file, seen)) return false
    const key = createHash('sha256')
      .update(`${basename(file)}\n${seen}`)
      .digest('hex')
      .slice(0, 16)
    const claim = `${gate}.${key}`
    if (!publish(claim) && !(clearLeftover(claim) && publish(claim))) return false
    try {
      // judged again inside the claim: from here on nobody else may remove this record
      if (recordAt(file) !== seen || !isLeftover(file, seen) || read(claim) !== token) return false
      return takeAway(file, seen, recordAt)
    } finally {
      if (read(claim) === token) removeFile(claim)
    }
  }
  const made = create()
  if (made !== 'exists') return made
  const judged = read()
  if (judged === undefined) {
    const again = create() // it vanished between the two looks
    return again === 'exists' ? null : again
  }
  const holder = holderOf(judged)
  if (holder === 'live' || holder === 'bare') return null
  if (holder === 'unnamed' && Date.now() - mtimeMs(path) < LOCK_STALE_MS) return null // names no pid: by its age
  // take over, one taker at a time
  ensureKeyDirAt(p.bridgeKeyJoinDir)
  const atGate = lstatOrNull(gate)
  if (atGate?.isSymbolicLink())
    clearLeftover(gate) // a link at the gate is no gate: remove the link itself, never what it points at
  else if (atGate && !atGate.isFile())
    throw new Error(`Something that is not a file is in the way of a join, at ${gate}. Remove it and try again.`)
  if (!publish(gate)) {
    clearLeftover(gate) // another taker is in the gate; a leftover one is cleared for the next try, not now
    return null
  }
  try {
    if (read() !== judged) return null // it changed under us (another taker got there first): give way
    lockTestSeam.beforeRemove?.()
    if (read(gate) !== token) return null // the gate is no longer ours: give way
    if (!takeAway(path, judged, read)) return null
    const r = create()
    return r === 'exists' ? null : r
  } finally {
    if (read(gate) === token) removeFile(gate) // only our own gate
  }
}

const lstatOrNull = (path: string) => {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/** TESTS ONLY: runs inside a takeover, after its last check and before it removes the dead lock, where a second taker could get in. */
export const lockTestSeam: { beforeRemove?: () => void } = {}
