// What `apps revoke` was asked to turn off, one JSON string per line in apps/revokes.log. An open scan holds its answers
// until it writes the catalog, so a revoke cannot find an app that was just approved there. The scan reads this instead.
import { appendFileSync, readFileSync } from 'node:fs'
import { ensureDir } from '../fsutil.ts'
import type { AppPaths } from './paths.ts'

/** What `apps revoke <target>` names: a server, `server@source`, or the first 6 or more characters of an approval key. */
export const revokeMatches = (target: string, server: string, source: string, key: string): boolean =>
  server === target || `${server}@${source}` === target || (target.length >= 6 && key.startsWith(target))

/** Throws when the line cannot be written. */
export function noteRevoke(p: AppPaths, target: string): void {
  ensureDir(p.dir)
  appendFileSync(p.revokeLog, `${JSON.stringify(target)}\n`, { mode: 0o600 })
}

/** The log as it is now; empty when there is none yet. Throws when it cannot be read. */
export function readRevokeLog(p: AppPaths): string {
  try {
    return readFileSync(p.revokeLog, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw e
  }
}

/** The targets added to the log since it read `before`. Throws when that cannot be told for sure: a revoke could be lost. */
export function revokesSince(before: string, now: string): string[] {
  if (!now.startsWith(before)) throw new Error('entries are missing')
  return now
    .slice(before.length)
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => {
      const target: unknown = JSON.parse(l)
      if (typeof target !== 'string') throw new Error('an entry is not a name')
      return target
    })
}
