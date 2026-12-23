// Single use for device-signed frames (push registration, grant, act-device certificate, page changes, bug reports) and the
// bug inbox's report ids: one table, `core_push_nonces`, so every route that writes to it must prune it by the same rule.
import { APNS_REGISTRATION_SKEW_MS } from '@talos-app/protocol'
import type Database from 'better-sqlite3'

/** Is a signed `ts` within two minutes of `now`, either way? Both ends count as fresh. */
export function signedTsFresh(ts: string, now: number): boolean {
  return Math.abs(Date.parse(ts) - now) <= APNS_REGISTRATION_SKEW_MS
}

/**
 * Records a nonce; false when it was already used. `now` must be the time the frame's freshness was judged by, with no
 * `await` in between. A frame dated two minutes ahead is still fresh exactly `keepMs` (four minutes) after its first use, so
 * a row is dropped only once its time has PASSED (`<`, never `<=`). It is in the database, not memory, so it survives a
 * restart, and the insert is the check: a second one, even at the same instant, changes nothing.
 */
export function burnNonce(
  db: Database.Database,
  key: string,
  now: number,
  keepMs: number = 2 * APNS_REGISTRATION_SKEW_MS,
): boolean {
  db.prepare('delete from core_push_nonces where expires_at < ?').run(now)
  return (
    db.prepare('insert or ignore into core_push_nonces (nonce_key, expires_at) values (?, ?)').run(key, now + keepMs)
      .changes === 1
  )
}
