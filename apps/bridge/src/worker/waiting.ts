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

/** Where the bridge keeps that the owner tapped Go on for this cut turn (router/session-error-cards.ts), written before its message goes. */
export const goneOnKey = (thread: string, cutAt: string): string => `cut_gone_on:${thread}:${cutAt}`

/** Did they? False also when that cannot be told: a line too many is better than a cut turn nobody hears of. */
export function goneOn(home: string, thread: string, cutAt: string): boolean {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    db.exec('PRAGMA busy_timeout = 1000')
    return db.query('SELECT 1 FROM kv WHERE key = ?').get(goneOnKey(thread, cutAt)) !== null
  } catch {
    return false
  } finally {
    db?.close()
  }
}

/**
 * Is something of this thread still open: a card (its own, one its session raised, or one that asks to change its permissions: that
 * card names this very session), a set wake or a job in steps? A session with one is not compacted on its way to sleep
 * (sdk-thread/sleep-compact.ts). True also when that cannot be told.
 */
export function holdsOpen(home: string, thread: string): boolean {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    db.exec('PRAGMA busy_timeout = 1000')
    const raised = has(db, 'card_raisers') ? ' OR id IN (SELECT card_id FROM card_raisers WHERE thread_id = ?1)' : ''
    const target = " OR json_extract(binding_json, '$.payload.permission_mode.target.thread') = ?1"
    const asks = [`SELECT 1 FROM cards WHERE state = 'pending' AND (thread_id = ?1${raised}${target}) LIMIT 1`]
    if (has(db, 'wake_me'))
      asks.push("SELECT 1 FROM wake_me WHERE thread_id = ?1 AND state IN ('creating', 'pending', 'firing') LIMIT 1")
    if (has(db, 'step_jobs')) asks.push("SELECT 1 FROM step_jobs WHERE thread_id = ?1 AND state = 'open' LIMIT 1")
    const open = db
    return asks.some((sql) => open.query(sql).get(thread) !== null)
  } catch {
    return true
  } finally {
    db?.close()
  }
}
