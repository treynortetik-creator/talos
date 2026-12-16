// The background helper (`talos-app supervise`) says which code it started from, in `<home>/run/talos-helper-record.json`. The Mac app compares that with
// the kit's head and restarts a helper that runs older code (#1806). status.json's bridge_commit is the bridge's: a respawned bridge reports
// new code under an old helper, so it cannot stand in for this.
import { randomBytes } from 'node:crypto'
import { closeSync, constants, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HELPER_RECORD_FILE } from '../main-wake.ts'
import { BRIDGE_COMMIT } from '../version.ts'
import { takeLock } from './lock.ts'

export const HELPER_RECORD = HELPER_RECORD_FILE

type Audit = (event: string, fields?: Record<string, string>) => void

/** Written whole through a temp file, mode 0600. A failure never stops the helper (the app then restarts it once): it is audited, with the
 * error's code only. */
export function writeHelperRecord(
  home: string,
  commit: string | undefined,
  pid: number = process.pid,
  nowMs: number = Date.now(),
  audit?: Audit,
  suffix: () => string = () => randomBytes(8).toString('hex'),
): void {
  const path = join(home, HELPER_RECORD)
  // an unpredictable name, made new (O_EXCL) and never through a link (O_NOFOLLOW): a sandboxed agent cannot plant one to steer the write
  const tmp = `${path}.${suffix()}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const text = JSON.stringify({ pid, commit: commit ?? null, started_at: new Date(nowMs).toISOString() })
    try {
      unlinkSync(tmp)
    } catch {
      // nothing left over
    }
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      writeSync(fd, `${text}\n`)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (e) {
    try {
      unlinkSync(tmp)
    } catch {
      // none was made
    }
    audit?.('helper_record_failed', { code: String((e as NodeJS.ErrnoException).code ?? 'unknown') })
  }
}

/** `takeLock`, and only the helper that got the lock writes its record (a refused second supervisor must not overwrite the running one's). */
export function takeLockRecorded(home: string, audit?: Audit): boolean {
  if (!takeLock(home)) return false
  writeHelperRecord(home, BRIDGE_COMMIT, process.pid, Date.now(), audit)
  return true
}
