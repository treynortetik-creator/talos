import { randomUUID } from 'node:crypto'
import { closeSync, constants, linkSync, openSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
] as const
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
