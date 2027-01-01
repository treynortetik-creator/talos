// Does a message still wait for a thread's session? Asked by the SDK runner before it acts on a message it still owes
// (sdk-thread/folder-debt.ts `debtPaid`): the last turn may have read it, Main may have taken it since, or the owner dropped it. Read
// only, on a short handle of its own: the runner lives in the supervisor's process, which holds no database.
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { WAITING_TASK_SQL, waitingTaskSince } from '../peer/ledger.ts'

const has = (db: Database, table: string): boolean =>
  db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null

/**
 * True when `read_inbound` would find something for this thread: a routed message nobody claimed (not one the owner has already given to
 * Main, nor one whose files are not in the thread's inbox yet), or a fleet job offered to it again. Null when that cannot be told.
 * `since`: only what arrived later than this counts (a Stop asks what is newer than the turn it stopped).
 */
export function messageWaits(home: string, thread: string, now: number, since = 0): boolean | null {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    db.exec('PRAGMA busy_timeout = 1000')
    const routed = db
      .query(
        `SELECT 1 FROM worker_routes r WHERE r.thread_id = ? AND r.held_files = 0 AND COALESCE(r.first_woke_at, r.woke_at) > ?
         AND NOT EXISTS (SELECT 1 FROM inbound_claims c WHERE c.message_id = r.message_id)
         AND NOT EXISTS (SELECT 1 FROM route_offers o WHERE o.message_id = r.message_id AND o.taken_at IS NOT NULL) LIMIT 1`,
      )
      .get(thread, since)
    if (routed !== null) return true
    if (!has(db, 'fleet_jobs')) return false
    return (
      db
        .query(`SELECT 1 FROM fleet_jobs WHERE ${WAITING_TASK_SQL} LIMIT 1`)
        .get(thread, Math.max(waitingTaskSince(now), since)) !== null
    )
  } catch {
    return null
  } finally {
    db?.close()
  }
}

/** A reply's words, short: how the record of a turn names a reply whose id it never heard (sdk-thread/rerun.ts). */
export const textMark = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 24)

/** A call's first sign can reach the supervisor a moment after its message was made. */
const REPLY_SLACK_MS = 1_000

/**
 * Did the thread's session send this reply (a call that began at `at`)? Yes: the server has it, or it is in the outbox and goes out by
 * itself. No: no such message was ever made. Null: it was made and neither is known, or that cannot be read.
 */
export function replySent(
  home: string,
  thread: string,
  reply: { at: number; text: string; to?: string },
): boolean | null {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    db.exec('PRAGMA busy_timeout = 1000')
    const rows = db
      .query<{ id: string; seq: number | null; json: string }, [string, string]>(
        "SELECT id, seq, json FROM messages WHERE thread_id = ? AND author = 'agent' AND created_at >= ?",
      )
      .all(reply.to ?? thread, new Date(reply.at - REPLY_SLACK_MS).toISOString())
      .filter((r) => textMark(JSON.parse(r.json).text ?? '') === reply.text)
    if (rows.length === 0) return false
    const waits = db.query("SELECT 1 FROM outbox WHERE type = 'reply' AND json_extract(json, '$.message.id') = ?")
    return rows.some((r) => r.seq !== null || waits.get(r.id) !== null) ? true : null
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
