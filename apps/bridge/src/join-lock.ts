// The join lock (`<home>/join.lock`): one join at a time, shared by join, --undo, --discard-unfinished and rotate. No key is read or
// written here. The file holds `<pid>.<token> with an optional space and process start time`; see `takeLock` for who may take it over and how.
import { randomBytes } from 'node:crypto'
import { closeSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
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
 * One join at a time. The lock file holds `<pid>.<token> with an optional space and process start time`: the owner checks the token is still its own before every risky step, and
 * releases only its own. Null when another join holds it:
 * - a holder whose pid is alive (or of another user, EPERM) is taken over only when its recorded start time proves that the pid was reused;
 * - a lock whose pid is gone (SIGKILL) is taken over at once, and one that names no pid after five minutes;
 * - a takeover is done under a gate file, one taker at a time: the taker judges the lock again inside the gate (the gate file is `join-keys/join.lock.takeover`; a folder there is refused with a sentence), removes it and makes its
 *   own with an exclusive create, so two takers can never both end up holding it (a taker that finds the lock changed gives way).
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
  /** An exclusive create: our lock, null when it was not ours after all, or 'exists'. */
  const create = (): Lock | null | 'exists' => {
    try {
      const fd = openSync(path, 'wx', 0o600)
      writeSync(fd, token)
      closeSync(fd)
      return read() === token ? mine() : null
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      return 'exists'
    }
  }
  const made = create()
  if (made !== 'exists') return made
  const judged = read()
  if (judged === undefined) {
    const again = create() // it vanished between the two looks
    return again === 'exists' ? null : again
  }
  const owner = Number(judged.split('.')[0])
  const known = Number.isInteger(owner) && owner > 0
  if (known && !pidIsGone(owner)) {
    const match = /^\d+\.[0-9a-f]{16}(?: (linux:[a-f0-9]{12}:\d+)|:v2 (utc:\d+))\n$/.exec(judged)
    const recorded = match?.[1] ?? match?.[2]
    const current = recorded && joinLockStartTime(owner)
    if (!recorded || !current || recorded.split(':')[0] !== current.split(':')[0] || recorded === current) return null
  }
  if (!known && Date.now() - mtimeMs(path) < LOCK_STALE_MS) return null // names no pid: by its age
  // take over, one taker at a time
  ensureKeyDirAt(p.bridgeKeyJoinDir)
  const atGate = lstatOrNull(gate)
  if (atGate?.isSymbolicLink())
    removeFile(gate) // a link at the gate is no gate: remove the link itself, never what it points at
  else if (atGate && !atGate.isFile())
    throw new Error(`Something that is not a file is in the way of a join, at ${gate}. Remove it and try again.`)
  let gateFd: number
  try {
    gateFd = openSync(gate, 'wx', 0o600)
    writeSync(gateFd, `${process.pid}\n`)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    // another taker is in the gate; one that died there (or sat for ten seconds) is cleared for the next try, not now
    const holder = Number(read(gate))
    if (pidIsGone(holder) || Date.now() - mtimeMs(gate) > 10_000) removeFile(gate)
    return null
  }
  try {
    if (read() !== judged) return null // it changed under us (another taker got there first): give way
    lockTestSeam.beforeRemove?.()
    removeFile(path)
    const r = create()
    return r === 'exists' ? null : r
  } finally {
    closeSync(gateFd)
    removeFile(gate)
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
