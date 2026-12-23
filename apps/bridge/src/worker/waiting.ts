// Does a message still wait for a thread's session? Asked by the SDK runner before it starts a session only for a message an earlier
// start left owed (sdk-thread/folder-debt.ts `debtPaid`): Main may have taken it since, or the owner dropped it. Read only, on a short
// handle of its own: the runner lives in the supervisor's process, which holds no database.
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { WAITING_TASK_SQL, waitingTaskSince } from '../peer/ledger.ts'

const has = (db: Database, table: string): boolean =>
  db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null

/**
 * True when `read_inbound` would find something for this thread: a routed message nobody claimed (not one the owner has already given to
 * Main, nor one whose files are not in the thread's inbox yet), or a fleet job offered to it again. Null when that cannot be told.
 */
export function messageWaits(home: string, thread: string, now: number): boolean | null {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    db.exec('PRAGMA busy_timeout = 1000')
    const routed = db
      .query(
        `SELECT 1 FROM worker_routes r WHERE r.thread_id = ? AND r.held_files = 0
         AND NOT EXISTS (SELECT 1 FROM inbound_claims c WHERE c.message_id = r.message_id)
         AND NOT EXISTS (SELECT 1 FROM route_offers o WHERE o.message_id = r.message_id AND o.taken_at IS NOT NULL) LIMIT 1`,
      )
      .get(thread)
    if (routed !== null) return true
    if (!has(db, 'fleet_jobs')) return false
    return (
      db.query(`SELECT 1 FROM fleet_jobs WHERE ${WAITING_TASK_SQL} LIMIT 1`).get(thread, waitingTaskSince(now)) !== null
    )
  } catch {
    return null
  } finally {
    db?.close()
  }
}
