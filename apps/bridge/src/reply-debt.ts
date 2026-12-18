// The record of owner messages a session has read and not yet answered (#2058). `read_inbound` arms a row, a reply, a card, an ask card or the
// `no_answer` tool settles it, and the turn-end check (reply-debt-decide.ts) reads it from the supervisor's side. It lives in history.sqlite
// because the tools run in the bridge and worker processes and the turn end is seen in the supervisor's. Rows hold ids, the thread and a
// clipped first line, never the whole message. Every method is safe to call at any time: a table that cannot be read or written means no
// debt (the owner is then no worse off than before this existed), and never an error in a reply or a read.
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { clipUnits } from '@talos-app/protocol'
import { applyDurableSync } from './sqlite-sync.ts'

export type DebtState = 'open' | 'nudged' | 'due' | 'answered' | 'no_answer' | 'posted' | 'abandoned'
export type Debt = {
  message_id: string
  /** `main`, or the dedicated thread whose session read the message. */
  session: string
  /** The thread the message belongs to (a lead's sub-thread differs from its session). */
  thread_id: string
  at: number
  state: DebtState
  nudged_at: number | null
  preview: string
}

/** A row older than this is a leftover, not an obligation (the kit hook's own limit). */
export const DEBT_MAX_AGE_MS = 3 * 3600_000
/** Settled rows stay this long, so a batch Main reads again is never armed twice. */
export const DEBT_KEEP_MS = 14 * 24 * 3600_000
const LIVE = "('open','nudged')"

/** Only what the owner wrote himself, as text or files: never a card tap, hand-off, schedule, wake, fleet message or outside sender. */
export function owesAnswer(meta: { trust?: unknown; kind?: unknown }): boolean {
  return meta.trust === 'owner' && (meta.kind === 'text' || meta.kind === 'file')
}

/** The first non-empty line, without control characters, at most 80 characters. */
export function previewOf(content: string): string {
  const first = content.split('\n').find((l) => l.trim() !== '') ?? ''
  const clean = [...first]
    .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c))
    .join('')
    .trim()
  return clipUnits(clean, 80)
}

const prepared = new WeakSet<Database>()
function prepare(db: Database) {
  if (prepared.has(db)) return
  db.run(
    "CREATE TABLE IF NOT EXISTS reply_debt (message_id TEXT PRIMARY KEY, session TEXT NOT NULL, thread_id TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL, nudged_at INTEGER, preview TEXT NOT NULL DEFAULT '')",
  )
  prepared.add(db)
}

export class ReplyDebt {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
    private readonly warn: (msg: string, f?: Record<string, unknown>) => void = () => {},
  ) {}

  private run<T>(what: string, fallback: T, fn: (db: Database) => T): T {
    try {
      prepare(this.db)
      return fn(this.db)
    } catch (e) {
      this.warn(`reply debt: ${what} failed`, { error: (e as Error).message })
      return fallback
    }
  }

  /** Records that `session` read an owner message. False when it is not one, or it was armed before (settled ones count). */
  arm(
    session: string,
    thread: string,
    messageId: string,
    content: string,
    meta: { trust?: unknown; kind?: unknown },
  ): boolean {
    if (!owesAnswer(meta) || !messageId) return false
    return this.run('arm', false, (db) => {
      const at = this.now()
      db.query('DELETE FROM reply_debt WHERE at < ?').run(at - DEBT_KEEP_MS)
      return (
        db
          .query(
            "INSERT OR IGNORE INTO reply_debt(message_id,session,thread_id,at,state,preview) VALUES (?,?,?,?,'open',?)",
          )
          .run(messageId, session, thread, at, previewOf(content)).changes === 1
      )
    })
  }

  /** The ids of the unanswered messages of one thread right now: what a post made at this moment can settle. */
  snapshot(thread: string): Set<string> {
    return this.run('snapshot', new Set<string>(), (db) => {
      const rows = db
        .query<{ message_id: string }, [string]>(
          `SELECT message_id FROM reply_debt WHERE thread_id=? AND state IN ('open','nudged','due')`,
        )
        .all(thread)
      return new Set(rows.map((r) => r.message_id))
    })
  }

  /** A post in `thread` (or the no-answer tool) settles the messages of `ids`, or all of that thread's when `ids` is not given. */
  settle(thread: string, ids?: ReadonlySet<string>, as: 'answered' | 'no_answer' = 'answered'): number {
    if (ids?.size === 0) return 0
    return this.run('settle', 0, (db) => {
      let n = 0
      const q = db.query(
        `UPDATE reply_debt SET state=? WHERE message_id=? AND thread_id=? AND state IN ('open','nudged','due')`,
      )
      const all = ids ?? this.snapshot(thread)
      for (const id of all) n += q.run(as, id, thread).changes
      return n
    })
  }

  /** The rows a session still owes, oldest first. Rows past DEBT_MAX_AGE_MS are given up on the way. */
  owed(session: string): Debt[] {
    return this.run('owed', [] as Debt[], (db) => {
      db.query(`UPDATE reply_debt SET state='abandoned' WHERE state IN ${LIVE} AND at < ?`).run(
        this.now() - DEBT_MAX_AGE_MS,
      )
      return db
        .query<Debt, [string]>(`SELECT * FROM reply_debt WHERE session=? AND state IN ${LIVE} ORDER BY at, message_id`)
        .all(session)
    })
  }

  /** Every session that has an open or nudged row (the router's pane check). */
  owedAll(): Debt[] {
    return this.run('owedAll', [] as Debt[], (db) =>
      db.query<Debt, []>(`SELECT * FROM reply_debt WHERE state IN ${LIVE} ORDER BY at, message_id`).all(),
    )
  }

  /** Moves live rows (open, nudged, due) to `state`; a row that was settled meanwhile stays settled. */
  set(ids: readonly string[], state: DebtState): void {
    this.run('set', undefined, (db) => {
      const q = db.query(
        `UPDATE reply_debt SET state=?, nudged_at=COALESCE(?, nudged_at) WHERE message_id=? AND state IN ('open','nudged','due')`,
      )
      const at = state === 'nudged' ? this.now() : null
      for (const id of ids) q.run(state, at, id)
    })
  }

  /** Runs `fn` as one write transaction, so rows it read cannot be settled under it before it writes. Throws what `fn` throws. */
  atomically<T>(fn: () => T): T {
    prepare(this.db)
    return this.db.transaction(fn).immediate()
  }

  /** The rows the router is to tell the owner about. */
  due(): Debt[] {
    return this.run('due', [] as Debt[], (db) =>
      db.query<Debt, []>(`SELECT * FROM reply_debt WHERE state='due' ORDER BY at, message_id`).all(),
    )
  }

  /** A session started over: what it had read is the earlier-run report's business, not a nudge's. */
  abandon(session: string): void {
    this.run('abandon', undefined, (db) => {
      db.query(`UPDATE reply_debt SET state='abandoned' WHERE session=? AND state IN ${LIVE}`).run(session)
    })
  }

  get(messageId: string): Debt | undefined {
    return this.run(
      'get',
      undefined,
      (db) => db.query<Debt, [string]>('SELECT * FROM reply_debt WHERE message_id=?').get(messageId) ?? undefined,
    )
  }
}

/**
 * The supervisor's own short-lived handle on the same file (it holds no database of its own). The file is only opened, never made: a
 * bridge that has not made history.sqlite yet owes nothing. Null when it cannot be opened.
 */
export function withDebt<T>(home: string, now: () => number, fn: (d: ReplyDebt) => T, fallback: T): T {
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readwrite: true })
    db.exec('PRAGMA busy_timeout = 5000')
    applyDurableSync(db)
    return fn(new ReplyDebt(db, now))
  } catch {
    return fallback
  } finally {
    try {
      db?.close()
    } catch {}
  }
}
