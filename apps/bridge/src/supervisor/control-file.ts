import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { loadFlock } from '../app-managed.ts'
import { readSmallFile } from '../small-file.ts'
import { SUPERVISOR_FILES } from './lock.ts'

export const CONTROL_WORDS = [
  'start',
  'start-anyway',
  'start-agent',
  'start-agent-anyway',
  'stop',
  'stop-session',
  'stop-terminal',
  /** The Mac app's "Quit and stop": the owner's Stop, marked so the next open may lift it (#1655). */
  'stop-quit',
] as const
/** 'owner' (or an unreadable marker), 'agent' (a stop run from a session or a terminal), or 'none' when Main is not stopped. */
export function stopMarkerKind(home: string): 'none' | 'owner' | 'agent' {
  const path = join(home, SUPERVISOR_FILES.stopped)
  if (!existsSync(path)) return 'none'
  try {
    return /^stopped-by: agent (?:session|terminal)$/m.test(readFileSync(path, 'utf8').slice(0, 256))
      ? 'agent'
      : 'owner'
  } catch {
    return 'owner'
  }
}
export function stoppedAfter(home: string, requestedAt: number): boolean {
  const marker = readSmallFile(join(home, SUPERVISOR_FILES.stopped), 256)
  return marker.kind === 'data' && Date.parse(marker.text.split('\n')[0] ?? '') > requestedAt
}

/** Publish a complete word only if the supervisor's single request slot is free. */
export async function queueControl(
  home: string,
  word: (typeof CONTROL_WORDS)[number],
  requestedAt: number,
  afterPublish?: () => Promise<void>,
): Promise<boolean> {
  const control = join(home, SUPERVISOR_FILES.control)
  // A CLI writer can retract its own unclaimed request on timeout. Keep all other writers
  // out until it has observed the claim or retracted; the kernel drops the lock on exit.
  const flock = await loadFlock()
  if (!flock) throw new Error('Could not lock the supervisor control file')
  const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    if (flock(fd, 2 | 4) !== 0) return false // LOCK_EX | LOCK_NB
    const tmp = `${control}.${randomUUID()}.tmp`
    writeFileSync(tmp, `${word}\n`, { mode: 0o600, flag: 'wx' })
    try {
      const stamp = new Date(requestedAt)
      utimesSync(tmp, stamp, stamp)
      linkSync(tmp, control)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw e
    } finally {
      unlinkSync(tmp)
    }
    await afterPublish?.()
    return true
  } finally {
    closeSync(fd)
  }
}

/**
 * The phone's way in: the owner's last word wins. Under the same flock, a word nobody has claimed yet is replaced by the new one
 * in a single rename, so the supervisor sees either the old word or the new one, never neither and never both. A word the
 * supervisor already claimed was renamed away from this name before we got here (claimControl) and is never touched; ours then
 * waits in the slot for the next claim. Nothing here waits: a busy lock (a CLI writer is between publishing and its claim) or
 * a slot that is not a plain file is answered at once as 'busy'.
 * `abort` runs under the lock just before anything is published and may throw (the bridge is stopping): nothing is written then.
 */
export async function replaceControl(
  home: string,
  word: (typeof CONTROL_WORDS)[number],
  requestedAt: number,
  abort?: () => void,
): Promise<'queued' | 'replaced' | 'busy'> {
  const control = join(home, SUPERVISOR_FILES.control)
  const flock = await loadFlock()
  if (!flock) throw new Error('Could not lock the supervisor control file')
  const fd = openSync(home, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    if (flock(fd, 2 | 4) !== 0) return 'busy'
    abort?.()
    const tmp = `${control}.${randomUUID()}.tmp`
    writeFileSync(tmp, `${word}\n`, { mode: 0o600, flag: 'wx' })
    try {
      const stamp = new Date(requestedAt)
      utimesSync(tmp, stamp, stamp)
      try {
        linkSync(tmp, control)
        return 'queued'
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      let plain = false
      try {
        plain = lstatSync(control).isFile()
      } catch {
        plain = true // claimed away in the meantime: the rename below simply publishes
      }
      if (!plain) return 'busy'
      // FOLLOWUP (R2-3): if the supervisor claimed the earlier word between the failed link and this rename, we publish fresh
      // but still report 'replaced'. The word is right; only the owner-facing text is slightly off.
      renameSync(tmp, control)
      return 'replaced'
    } finally {
      try {
        unlinkSync(tmp)
      } catch {
        // renamed into place
      }
    }
  } finally {
    closeSync(fd)
  }
}
