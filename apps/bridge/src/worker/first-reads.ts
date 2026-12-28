// The messages a thread's turn was started with (sdk-thread/first-turn.ts), from the hub's claim until that turn has them for certain.
// Never lost, never twice: a claim made for a turn is written here in the same step, and only a turn that surely took its message drops the
// row. Any other end gives the message back, as if nobody had read it. The hub, the thread's own bridge and the supervisor share this table.
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { applyDurableSync } from '../sqlite-sync.ts'
import { ownersMessage, WORKER_KINDS } from './busy-line.ts'
import { WorkerStore } from './store.ts'

const TABLE =
  'CREATE TABLE IF NOT EXISTS first_reads (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, turn TEXT NOT NULL, went_in INTEGER NOT NULL DEFAULT 0)'
const has = (db: Database, table: string): boolean =>
  db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== null

/** The hub looks again this often whether such a message came back after its deadline. */
export const FIRST_READ_LOOK_MS = 60_000

/** Notes which messages were claimed for `turn`; called inside the claim's own transaction. */
export function noteFirstReads(db: Database, thread: string, turn: string, ids: readonly string[]): void {
  db.run(TABLE)
  const add = db.query('INSERT OR REPLACE INTO first_reads(message_id, thread_id, turn) VALUES (?, ?, ?)')
  for (const id of ids) add.run(id, thread, turn)
}

/** Is this message claimed for a turn that may still give it back? */
export const inFirstRead = (db: Database, messageId: string): boolean =>
  has(db, 'first_reads') && db.query('SELECT 1 FROM first_reads WHERE message_id=?').get(messageId) !== null

/**
 * Gives messages back: `turn` names one turn's, none the thread's that never went into any. One that was answered, or that the owner was
 * told about, keeps its claim. Returns how many wait again.
 */
export function giveBackFirstReads(db: Database, thread: string, turn?: string): number {
  if (!has(db, 'first_reads')) return 0
  return db
    .transaction(() => {
      const rows = db
        .query<{ message_id: string }, [string, string | null]>(
          'SELECT message_id FROM first_reads WHERE thread_id=?1 AND ((?2 IS NULL AND went_in=0) OR turn=?2)',
        )
        .all(thread, turn ?? null)
      const debts = has(db, 'reply_debt')
      let back = 0
      for (const { message_id: id } of rows) {
        db.query('DELETE FROM first_reads WHERE message_id=?').run(id)
        const done =
          db.query('SELECT 1 FROM claim_settled WHERE message_id=?').get(id) !== null ||
          (debts &&
            db
              .query("SELECT 1 FROM reply_debt WHERE message_id=? AND state IN ('answered','no_answer','posted')")
              .get(id) !== null)
        if (done) continue
        back += db
          .query('DELETE FROM inbound_claims WHERE message_id=? AND claimed_by=?')
          .run(id, `worker:${thread}`).changes
        // not read after all, so no answer is owed for it yet: the next read records it anew
        if (debts) db.query('DELETE FROM reply_debt WHERE message_id=? AND session=?').run(id, thread)
      }
      return back
    })
    .immediate()
}

/** The supervisor's own short handle on the file; `fallback` when there is none or it cannot be used now. */
function withFile<T>(home: string, fallback: T, fn: (db: Database) => T): T {
  const file = join(home, 'history.sqlite')
  if (!existsSync(file)) return fallback
  let db: Database | undefined
  try {
    db = new Database(file, { readwrite: true })
    db.exec('PRAGMA busy_timeout = 5000')
    applyDurableSync(db)
    return has(db, 'first_reads') ? fn(db) : fallback
  } catch {
    return fallback
  } finally {
    db?.close()
  }
}

/** The supervisor's word right before the message goes in. False: it was given back meanwhile, so it must not go in. */
export const takeFirstRead = (home: string, turn: string): boolean =>
  withFile(home, false, (db) => db.query('UPDATE first_reads SET went_in=1 WHERE turn=?').run(turn).changes > 0)

/**
 * The owner stopped the thread's turn that began at `since`: what its session read is done for good, no longer owed an answer or a report. A
 * turn that was started to read (`pointer`) and had read nothing yet was started for the owner's words that waited then: they are retired,
 * so nothing gives them out later. Throws when it cannot be written.
 */
export function endStoppedTurn(home: string, thread: string, since: number, now: number, pointer: boolean): void {
  const db = new Database(join(home, 'history.sqlite'), { readwrite: true })
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    applyDurableSync(db)
    const store = new WorkerStore(db)
    db.transaction(() => {
      const unsent = (id: string) =>
        has(db, 'first_reads') && !!db.query('SELECT 1 FROM first_reads WHERE message_id=? AND went_in=0').get(id)
      const read = store.openClaims().filter((c) => c.thread_id === thread && WORKER_KINDS.has(c.kind))
      store.settleClaims(
        read.map((c) => c.message_id).filter((id) => !unsent(id)),
        now,
      )
      const claimed = 'SELECT 1 FROM inbound_claims WHERE claimed_by=? AND at>=?'
      if (!pointer || db.query(claimed).get(`worker:${thread}`, since)) return
      for (const r of store.waiting(thread))
        if (r.woke_at <= since && !r.held_files && ownersMessage(r.notification))
          store.supersede(r.message_id, thread, now, 'dropped')
    }).immediate()
  } finally {
    db.close()
  }
}

/** The turn has its message for certain (`arrived`), or it goes back. */
export const settleFirstRead = (home: string, thread: string, turn: string, arrived: boolean): number =>
  withFile(home, 0, (db) => {
    if (!arrived) return giveBackFirstReads(db, thread, turn)
    db.query('DELETE FROM first_reads WHERE turn=?').run(turn)
    return 0
  })

export type OpenRead = { ids: string[]; wentIn: boolean }
/** The turns of a thread that nobody has settled, each with its messages: what a supervisor that went away left. */
export const openFirstReads = (home: string, thread: string): Map<string, OpenRead> =>
  withFile(home, new Map<string, OpenRead>(), (db) => {
    const turns = new Map<string, OpenRead>()
    const rows = db
      .query<{ turn: string; message_id: string; went_in: number }, [string]>(
        'SELECT turn, message_id, went_in FROM first_reads WHERE thread_id=?',
      )
      .all(thread)
    for (const { turn, message_id, went_in } of rows)
      turns.set(turn, { ids: [...(turns.get(turn)?.ids ?? []), message_id], wentIn: went_in === 1 })
    return turns
  })
