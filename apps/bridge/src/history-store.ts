// history.sqlite (bun:sqlite, WAL): the Mac's message history, seen ids (survive restarts), the card ledger (4.5), the
// durable outbox and a small kv table. Shared by the live bridge, headless processes and the CLI.
import { Database } from 'bun:sqlite'
import type { MessageT } from '@talos-app/protocol'
import { installSearchIndex } from './search/install.ts'
import { isShareOnly } from './share-only.ts'
import { addColumnIfMissing } from './sqlite-add-column.ts'
import { applyDurableSync } from './sqlite-sync.ts'
import { applySqliteTestSeam } from './sqlite-test-seam.ts'

// Must outlast the inbound ts window (8 d back, 2 min future skew, see inbound.ts) or a pruned id can be replayed.
/** Finished cards age out; pending cards and the unsent outbox are never cut early. Messages stay unless the owner set a time (chat-keep.ts). */
export const CARD_RETENTION_MS = 30 * 24 * 3600_000

/** How far ahead of the Mac's clock a signed frame's own time may be (the phone's clock runs a little fast). */
export const MAX_FUTURE_MS = 2 * 60_000

export const SEEN_RETENTION_MS = 8 * 24 * 3600_000 + 2 * 60_000 + 3600_000

const OLD_ROW = 'created_at < ? AND (copied_at IS NULL OR copied_at < ?)'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  ord INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  seq INTEGER,
  created_at TEXT NOT NULL,
  author TEXT NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, ord);
CREATE INDEX IF NOT EXISTS messages_seq ON messages(thread_id, seq);
-- timelinePage: the rows the relay never numbered (card rows, a reply still waiting for its ack), a small share of a thread
CREATE INDEX IF NOT EXISTS messages_noseq ON messages(thread_id, ord) WHERE seq IS NULL;
-- previousOwnerAt: the owner's last row in a thread before a time
CREATE INDEX IF NOT EXISTS messages_author_time ON messages(thread_id, author, created_at);
-- pruneOld: the retention delete is a range on created_at; files.sent no longer reads this one (it walks messages_instant)
CREATE INDEX IF NOT EXISTS messages_time ON messages(created_at, id);
-- files.sent: the same walk by instant (created_at may carry any UTC offset), so order and cursor never sort per page
CREATE INDEX IF NOT EXISTS messages_instant ON messages(julianday(created_at), id);
CREATE TABLE IF NOT EXISTS seen_ids (id TEXT PRIMARY KEY, at INTEGER NOT NULL, outcome TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  origin TEXT NOT NULL,
  risk TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution_json TEXT,
  actor TEXT NOT NULL DEFAULT 'agent',
  frame_json TEXT,
  explain_json TEXT
);
CREATE TABLE IF NOT EXISTS outbox (
  ord INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  card_id TEXT
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- MCP apps (MCP-APPS-SPEC M5.5). No arguments column: they live in the pending file and, when carded, the card ledger.
CREATE TABLE IF NOT EXISTS app_views (
  view_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  server TEXT NOT NULL,
  source TEXT NOT NULL,
  tool TEXT NOT NULL,
  resource_uri TEXT NOT NULL,
  approval_key TEXT NOT NULL,
  shown_at TEXT NOT NULL,
  calls_until TEXT NOT NULL,
  state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS app_views_thread ON app_views(thread_id, state);
CREATE TABLE IF NOT EXISTS app_requests (
  request_id TEXT PRIMARY KEY,
  view_id TEXT NOT NULL,
  method TEXT NOT NULL,
  created_at TEXT NOT NULL,
  state TEXT NOT NULL,
  card_id TEXT,
  tool_use_id TEXT,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS app_requests_view ON app_requests(view_id);
`

/**
 * What a message write did, told to `onWrite` listeners after its statement ran. A write on its own
 * has committed by then. One made inside a caller's transaction (a post and its outbox row, transport.ts) has not: the listener
 * runs inside that transaction, and what it writes to this database is kept or rolled back with the message. The search index
 * listens; a listener can never fail or roll back the write. `setSeq` is not forwarded: seq isn't indexed.
 */
export type HistoryWrite =
  | { op: 'upsert'; ord: number; msg: MessageT }
  | { op: 'transcript'; ord: number; msg: MessageT }
  | { op: 'prune'; before_iso: string }
export type HistoryListener = (ev: HistoryWrite) => void

export type HistoryQuery = {
  thread_id: string
  limit: number
  beforeSeq?: number
  beforeTs?: string
  beforeId?: string
  /**
   * Page in timeline order (see `timelinePage`) when there is no cursor at all: the app's first page, which its next
   * request continues with `beforeSeq`. Without it a cursorless page is the newest by arrival, as the agent's tools read.
   */
  timeline?: boolean
}

/** The place of rows from before a thread's first numbered one: below every number, the negative ones included. */
const BEFORE_ALL = Number.MIN_SAFE_INTEGER

/** A stored row as a message. The seq column wins: `setSeq` updates it without rewriting the JSON. */
function rowMessage(r: { json: string; seq: number | null }): MessageT {
  const m = JSON.parse(r.json) as MessageT
  if (r.seq !== null) m.seq = r.seq
  return m
}

export class HistoryStore {
  readonly db: Database
  private listeners: HistoryListener[] = []

  constructor(path: string) {
    this.db = new Database(path, { create: true })
    this.db.exec('PRAGMA journal_mode = WAL')
    applyDurableSync(this.db) // the product's syncing (sqlite-sync.ts), before the test seam can lower it
    applySqliteTestSeam(this.db) // nothing outside the bridge's tests (sqlite-test-seam.ts)
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(SCHEMA)
    // outbox rows from before the attempt counter existed
    addColumnIfMissing(this.db, 'outbox', 'attempts', 'INTEGER NOT NULL DEFAULT 0')
    // and from before a card.create row named its card beside the JSON (outbox-drop.ts needs it when the JSON is damaged)
    addColumnIfMissing(this.db, 'outbox', 'card_id', 'TEXT')
    // cards from before Schedules: every old row was minted by the agent (docs/SCHEDULES.md S3.4)
    addColumnIfMissing(this.db, 'cards', 'actor', "TEXT NOT NULL DEFAULT 'agent'")
    // the card.create the relay took, kept while the card waits (keepCardFrame)
    addColumnIfMissing(this.db, 'cards', 'frame_json', 'TEXT')
    // the card.update with a permission card's explanation, kept as long (keepCardExplain)
    addColumnIfMissing(this.db, 'cards', 'explain_json', 'TEXT')
    // a row copied from an earlier Claude chat keeps the chat's own time in created_at; this is when it came in (pruneOld)
    addColumnIfMissing(this.db, 'messages', 'copied_at', 'TEXT')
    // the number an earlier server gave a row, once a move gave it a new one (history-move.ts)
    addColumnIfMissing(this.db, 'messages', 'seq_before_move', 'INTEGER')
  }

  private isClosed = false

  /** True once `close()` ran: a late write from work that outlived a stop is skipped, not thrown (inbound.ts). */
  get closed(): boolean {
    return this.isClosed
  }

  close() {
    this.isClosed = true
    this.db.close()
  }

  // ---- write listeners -------------------------------------------------------------

  /** Registers a write listener (see `HistoryWrite` for when it runs); returns its remover. `openHistory()` installs the search index. */
  onWrite(fn: HistoryListener): () => void {
    this.listeners.push(fn)
    return () => {
      this.listeners = this.listeners.filter((x) => x !== fn)
    }
  }

  /** Listener count (tests). */
  writeListeners(): number {
    return this.listeners.length
  }

  /** Called after a write's statement ran, inside the caller's transaction if there is one. A throwing listener is swallowed. */
  private told(ev: HistoryWrite) {
    for (const fn of this.listeners) {
      try {
        fn(ev)
      } catch {
        // The index keeps its own dirty flag; nothing here may surface to the writer.
      }
    }
  }

  private ordOf(id: string): number | undefined {
    const r = this.db.query('SELECT ord FROM messages WHERE id = ?').get(id) as { ord: number } | null
    return r?.ord
  }

  // ---- seen ids ----------------------------------------------------------------------------------------------

  hasSeen(id: string): boolean {
    return this.db.query('SELECT 1 FROM seen_ids WHERE id = ?').get(id) !== null
  }

  /** What was decided about a frame id ('ok', 'rejected:<code>', ...), or null when it was never marked. */
  seenOutcome(id: string): string | null {
    const r = this.db.query('SELECT outcome FROM seen_ids WHERE id = ?').get(id) as { outcome: string } | null
    return r ? r.outcome : null
  }

  markSeen(id: string, at: number, outcome = 'ok') {
    this.db.query('INSERT OR IGNORE INTO seen_ids (id, at, outcome) VALUES (?, ?, ?)').run(id, at, outcome)
  }

  /** Takes an id back out of the seen ids: for a hand-over that was refused before anything was delivered (stopping.ts). */
  unmarkSeen(id: string) {
    this.db.query('DELETE FROM seen_ids WHERE id = ?').run(id)
  }

  pruneSeen(now: number) {
    this.db.query('DELETE FROM seen_ids WHERE at < ?').run(now - SEEN_RETENTION_MS)
  }

  /** Drops old messages and finished cards (never pending ones). The outbox is not cut here: `flushOutbox` decides what
   * is given up on (transport.ts) and tells the agent. Returns the row counts. */
  pruneOld(now: number, opts: { historyDays?: number } = {}): { messages: number; cards: number } {
    const iso = (ms: number) => new Date(now - ms).toISOString()
    const del = (sql: string, ...a: Array<string | number>) => this.db.query(sql).run(...a).changes
    // 0, the default, keeps messages for good: only a number above 0 deletes any
    const days = opts.historyDays ?? 0
    const before = iso(days * 24 * 3600_000)
    const out = {
      messages:
        days > 0
          ? // a copied row's time here starts at the copy, however old the chat was
            del(`DELETE FROM messages WHERE ${OLD_ROW}`, before, before)
          : 0,
      cards: del("DELETE FROM cards WHERE state != 'pending' AND created_at < ?", iso(CARD_RETENTION_MS)),
    }
    // a note for the agent goes with its message (`noticesBefore`)
    del(
      "DELETE FROM kv WHERE key >= 'agent_later:' AND key < 'agent_later;' AND substr(key, 13) NOT IN (SELECT id FROM messages)",
    )
    if (out.messages > 0 && this.listeners.length) this.told({ op: 'prune', before_iso: before })
    return out
  }

  /** How many messages `pruneOld` would delete at `days`. */
  countOld(now: number, days: number): number {
    const before = new Date(now - days * 24 * 3600_000).toISOString()
    return (this.db.query(`SELECT count(*) AS n FROM messages WHERE ${OLD_ROW}`).get(before, before) as { n: number }).n
  }

  // ---- messages ----------------------------------------------------------------------------------------------

  addMessage(m: MessageT) {
    this.db
      .query(
        'INSERT INTO messages (id, thread_id, seq, created_at, author, json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seq = CASE WHEN messages.seq < 0 THEN messages.seq ELSE COALESCE(excluded.seq, messages.seq) END, json = excluded.json',
      )
      .run(m.id, m.thread_id, m.seq ?? null, m.created_at, m.author, JSON.stringify(m))
    if (!this.listeners.length) return
    const ord = this.ordOf(m.id)
    if (ord !== undefined) this.told({ op: 'upsert', ord, msg: m })
  }

  /**
   * The rows of one copied chat, all or none, for a thread that is not made yet (past-chats/add.ts). Rows an earlier copy left there when
   * it was stopped before it made the thread go in the same transaction, so a second try never shows the chat twice.
   */
  addImported(rows: readonly MessageT[], copiedAt: string) {
    const clear = this.db.query('DELETE FROM messages WHERE thread_id = ? AND copied_at IS NOT NULL')
    const add = this.db.query(
      'INSERT INTO messages (id, thread_id, seq, created_at, author, json, copied_at) VALUES (?, ?, NULL, ?, ?, ?, ?)',
    )
    let cleared = 0
    this.db
      .transaction(() => {
        for (const id of new Set(rows.map((m) => m.thread_id))) cleared += clear.run(id).changes
        for (const m of rows) add.run(m.id, m.thread_id, m.created_at, m.author, JSON.stringify(m), copiedAt)
      })
      .immediate()
    if (!this.listeners.length) return
    if (cleared > 0) this.told({ op: 'prune', before_iso: new Date(0).toISOString() })
    for (const msg of rows) {
      const ord = this.ordOf(msg.id)
      if (ord !== undefined) this.told({ op: 'upsert', ord, msg })
    }
  }

  /** One stored message by id, or undefined (never stored, or aged out). */
  getMessage(id: string): MessageT | undefined {
    const row = this.db.query('SELECT json, seq FROM messages WHERE id = ?').get(id) as {
      json: string
      seq: number | null
    } | null
    if (!row) return undefined
    try {
      return rowMessage(row)
    } catch {
      return undefined
    }
  }

  /** Removes one message (a row whose frame was never accepted). Listeners hear it as a prune: they drop what no longer exists. */
  deleteMessage(id: string) {
    const r = this.db.query('DELETE FROM messages WHERE id = ?').run(id)
    if (r.changes > 0 && this.listeners.length) this.told({ op: 'prune', before_iso: new Date(0).toISOString() })
  }

  /**
   * Forgets one thread: its messages, cards and shown app views (with their requests). Returns the message count. Only rows keyed
   * by that thread id; the outbox and the seen-ids are shared and stay. Listeners hear it as a prune, so the search index drops
   * what no longer exists.
   */
  deleteThread(threadId: string): number {
    const q = (sql: string) => this.db.query(sql).run(threadId).changes
    const gone = this.db.transaction(() => {
      q('DELETE FROM app_requests WHERE view_id IN (SELECT view_id FROM app_views WHERE thread_id = ?)')
      q('DELETE FROM app_views WHERE thread_id = ?')
      q('DELETE FROM cards WHERE thread_id = ?')
      return q('DELETE FROM messages WHERE thread_id = ?')
    })()
    if (gone > 0 && this.listeners.length) this.told({ op: 'prune', before_iso: new Date(0).toISOString() })
    return gone
  }

  /** A negative number is a place an earlier server's row was given (history-move.ts): a late ack leaves it. */
  setSeq(id: string, seq: number) {
    this.db.query('UPDATE messages SET seq = ? WHERE id = ? AND (seq IS NULL OR seq >= 0)').run(seq, id)
  }

  updateTranscript(id: string, transcript: NonNullable<MessageT['transcript']>) {
    const row = this.db.query('SELECT json FROM messages WHERE id = ?').get(id) as { json: string } | null
    if (!row) return
    const msg = { ...JSON.parse(row.json), transcript } as MessageT
    this.db.query('UPDATE messages SET json = ? WHERE id = ?').run(JSON.stringify(msg), id)
    if (!this.listeners.length) return
    const ord = this.ordOf(id)
    if (ord !== undefined) this.told({ op: 'transcript', ord, msg })
  }

  /**
   * The notices kept for the agent (`agent_later:<id>`, context.ts) that came to this thread between the owner's last message and
   * `messageId`. By order of arrival, so a phone's wrong clock loses none, a message handed over twice brings the same ones, and
   * the message after it brings none.
   */
  noticesBefore(threadId: string, messageId: string): string[] {
    return this.db
      .query<{ value: string }, [string, string]>(
        `SELECT k.value FROM kv k JOIN messages n ON n.id = substr(k.key, 13) JOIN messages me ON me.id = ?
         WHERE k.key >= 'agent_later:' AND k.key < 'agent_later;' AND n.thread_id = ? AND n.ord < me.ord AND NOT EXISTS (
           SELECT 1 FROM messages o WHERE o.thread_id = n.thread_id AND o.ord > n.ord AND o.ord < me.ord AND o.author = 'owner'
             AND o.copied_at IS NULL AND COALESCE(json_extract(o.json, '$.via'), 'app') != 'share')
         ORDER BY n.ord`,
      )
      .all(messageId, threadId)
      .map((r) => r.value)
  }

  /** Whether the agent has answered the owner yet, in any thread (its own hello and chats brought over do not count). */
  hasAnswered(): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM messages a WHERE a.author = 'agent' AND a.copied_at IS NULL AND EXISTS (
             SELECT 1 FROM messages o WHERE o.thread_id = a.thread_id AND o.author = 'owner' AND o.copied_at IS NULL AND o.ord < a.ord)
           LIMIT 1`,
        )
        .get() != null
    )
  }

  /**
   * When the owner last wrote in a thread before `before` (not counting `exceptId`), or undefined for the first message.
   * A share (via='share', or shared material with no typed words) is not the owner's words and is skipped, the same rule as
   * ownerAskedIn (share-only.ts). Nor is a row copied from an earlier Claude chat (`imported`).
   */
  previousOwnerAt(threadId: string, before: string, exceptId?: string): string | undefined {
    // a statement of its own, finalized: the early return would leave a cached query() mid-step, and its next use throws
    // "bad parameter or other API misuse" (Bun 1.3.11, macOS system SQLite)
    const stmt = this.db.prepare(
      "SELECT created_at, json FROM messages WHERE thread_id = ? AND author = 'owner' AND created_at < ? AND id != ? ORDER BY created_at DESC",
    )
    try {
      const rows = stmt.iterate(threadId, before, exceptId ?? '') as IterableIterator<{
        created_at: string
        json: string
      }>
      for (const r of rows) {
        try {
          const m = JSON.parse(r.json) as MessageT
          if (isShareOnly(m) || m.imported) continue
        } catch {
          continue // a row that does not parse is not evidence of the owner's words
        }
        return r.created_at
      }
      return undefined
    } finally {
      stmt.finalize()
    }
  }

  /** The owner's rows (any thread) created at or after `iso`, newest first, at most `limit`. Never one copied from an earlier Claude chat. */
  ownerRowsSince(iso: string, limit: number): MessageT[] {
    const rows = this.db
      .query(
        "SELECT json FROM messages WHERE author = 'owner' AND created_at >= ? AND json_extract(json, '$.imported') IS NULL ORDER BY ord DESC LIMIT ?",
      )
      .all(iso, limit) as Array<{ json: string }>
    return rows.map((r) => JSON.parse(r.json) as MessageT)
  }

  /**
   * The app's scroll-back: the newest `limit` rows of a thread in timeline order, below `beforeSeq` when given.
   *
   * The app has one cursor, the lowest seq it holds. Arrival order on the Mac (`ord`) is not seq order (a reply is stored
   * before the relay numbers it, so a message that arrives later can carry the lower seq), and some rows never get a
   * seq (card rows). So every row is given a place by seq: a numbered row at its own seq, an un-numbered one right
   * after the numbered row it arrived behind (before everything when there is none). Numbers an earlier server gave are
   * negative (history-move.ts). Rows that share a place
   * form a group, and a page never ends inside a group: a group that does not fit whole is left for the next page, or,
   * when it is all the page would hold, sent whole even if that is more than `limit`. The lowest seq in a page then
   * says exactly what is still to come, and walking the pages shows every row once.
   */
  private timelinePage(q: HistoryQuery): { messages: MessageT[]; hasMore: boolean } {
    type Row = { ord: number; seq: number | null; json: string; place: number }
    const numbered = (
      q.beforeSeq !== undefined
        ? this.db
            // messages_seq(thread_id, seq) serves this scan with no sort
            .query(
              'SELECT ord, seq, json FROM messages WHERE thread_id = ? AND seq IS NOT NULL AND seq < ? ORDER BY seq DESC, ord DESC LIMIT ?',
            )
            .all(q.thread_id, q.beforeSeq, q.limit + 1)
        : this.db
            .query(
              'SELECT ord, seq, json FROM messages WHERE thread_id = ? AND seq IS NOT NULL ORDER BY seq DESC, ord DESC LIMIT ?',
            )
            .all(q.thread_id, q.limit + 1)
    ) as Array<{ ord: number; seq: number; json: string }>
    // Rows below the last numbered row fetched cannot be in this page; its own group is kept so the cut can see it.
    const floor = numbered.length > q.limit ? (numbered[numbered.length - 1] as { seq: number }).seq : BEFORE_ALL
    const unnumbered = (
      this.db
        .query(
          `SELECT m.ord AS ord, m.json AS json, COALESCE((SELECT p.seq FROM messages p WHERE p.thread_id = m.thread_id
             AND p.ord < m.ord AND p.seq IS NOT NULL ORDER BY p.ord DESC LIMIT 1), ${BEFORE_ALL}) AS place
           FROM messages m WHERE m.thread_id = ? AND m.seq IS NULL`,
        )
        .all(q.thread_id) as Array<{ ord: number; json: string; place: number }>
    ).filter((r) => r.place >= floor && (q.beforeSeq === undefined || r.place < q.beforeSeq))
    // newest first: by place, and inside a group by arrival
    const rows: Row[] = [
      ...numbered.map((r) => ({ ...r, place: r.seq })),
      ...unnumbered.map((r) => ({ ...r, seq: null })),
    ].sort((a, b) => b.place - a.place || b.ord - a.ord)
    let take = Math.min(q.limit, rows.length)
    const placeAt = (i: number) => rows[i]?.place
    if (take < rows.length && placeAt(take) === placeAt(take - 1)) {
      // the cut falls inside a group: leave the group for the next page, unless it is all there is to send
      const split = placeAt(take) as number
      let start = take
      while (start > 0 && placeAt(start - 1) === split) start--
      if (start > 0) take = start
      else {
        // The whole group. The fetch above stopped at the limit, so read the group itself: its numbered row(s) and
        // every un-numbered row placed with them.
        const head = this.db
          .query('SELECT ord, seq, json FROM messages WHERE thread_id = ? AND seq = ? ORDER BY ord DESC')
          .all(q.thread_id, split) as Array<{ ord: number; seq: number; json: string }>
        const group: Row[] = [
          ...head.map((r) => ({ ...r, place: r.seq })),
          ...unnumbered.filter((r) => r.place === split).map((r) => ({ ...r, seq: null })),
        ].sort((a, b) => b.ord - a.ord)
        const older =
          split > BEFORE_ALL &&
          this.db.query('SELECT 1 FROM messages WHERE thread_id = ? AND seq < ? LIMIT 1').get(q.thread_id, split) !==
            null
        // un-numbered rows from before the first numbered one sit below every group
        const oldest =
          split > BEFORE_ALL &&
          this.db
            .query(
              'SELECT 1 FROM messages m WHERE m.thread_id = ? AND m.seq IS NULL AND NOT EXISTS (SELECT 1 FROM messages p WHERE p.thread_id = m.thread_id AND p.ord < m.ord AND p.seq IS NOT NULL) LIMIT 1',
            )
            .get(q.thread_id) !== null
        return { messages: group.reverse().map(rowMessage), hasMore: older || oldest }
      }
    }
    return { messages: rows.slice(0, take).reverse().map(rowMessage), hasMore: take < rows.length }
  }

  /**
   * A page of rows older than the row `beforeId` in timeline order (see `timelinePage`): the cursor's place is its seq,
   * or for a row with none the seq of the numbered row it arrived behind. Rows of that group that sort at or above the
   * cursor (it and the rows that arrived after it) are left out, the rest of the group is the start of this page.
   */
  private timelineBefore(q: HistoryQuery): { messages: MessageT[]; hasMore: boolean } {
    const cur = this.db.query('SELECT ord, seq, thread_id FROM messages WHERE id = ?').get(q.beforeId as string) as {
      ord: number
      seq: number | null
      thread_id: string
    } | null
    if (!cur || cur.thread_id !== q.thread_id) return { messages: [], hasMore: false }
    const place =
      cur.seq ??
      (
        this.db
          .query(
            'SELECT seq FROM messages WHERE thread_id = ? AND ord < ? AND seq IS NOT NULL ORDER BY ord DESC LIMIT 1',
          )
          .get(q.thread_id, cur.ord) as { seq: number } | null
      )?.seq ??
      BEFORE_ALL
    // the cursor's group, newest first: those that sort at or above the cursor are not older than it
    const skip = new Set(
      (
        this.db
          .query(
            `SELECT m.id AS id FROM messages m WHERE m.thread_id = ? AND m.ord >= ? AND
               (m.seq = ? OR (m.seq IS NULL AND COALESCE((SELECT p.seq FROM messages p WHERE p.thread_id = m.thread_id
                 AND p.ord < m.ord AND p.seq IS NOT NULL ORDER BY p.ord DESC LIMIT 1), ${BEFORE_ALL}) = ?))`,
          )
          .all(q.thread_id, cur.ord, place, place) as Array<{ id: string }>
      ).map((r) => r.id),
    )
    // A page never ends inside a group, so when the next group is wider than the page the wide page may hold only the
    // cursor's own group: widen until something older than the cursor shows up or nothing is left.
    let wide = this.timelinePage({ ...q, beforeSeq: place + 1, limit: q.limit + skip.size })
    for (let widen = q.limit + skip.size; wide.hasMore && wide.messages.every((m) => skip.has(m.id)); ) {
      widen *= 2
      wide = this.timelinePage({ ...q, beforeSeq: place + 1, limit: widen })
    }
    const kept = wide.messages.filter((m) => !skip.has(m.id))
    const messages = kept.slice(-q.limit)
    return { messages, hasMore: wide.hasMore || kept.length > q.limit }
  }

  /** Newest `limit` messages matching the filter, oldest first, and whether older ones remain. */
  page(q: HistoryQuery): { messages: MessageT[]; hasMore: boolean } {
    if (q.timeline && q.beforeId !== undefined && q.beforeTs === undefined && q.beforeSeq === undefined)
      return this.timelineBefore(q)
    if (q.beforeTs === undefined && q.beforeId === undefined && (q.beforeSeq !== undefined || q.timeline))
      return this.timelinePage(q)
    const where = ['thread_id = ?']
    const args: Array<string | number> = [q.thread_id]
    if (q.beforeSeq !== undefined) {
      where.push('seq IS NOT NULL AND seq < ?')
      args.push(q.beforeSeq)
    }
    if (q.beforeTs !== undefined) {
      where.push('created_at < ?')
      args.push(q.beforeTs)
    }
    if (q.beforeId !== undefined) {
      where.push('ord < (SELECT ord FROM messages WHERE id = ?)')
      args.push(q.beforeId)
    }
    const order = q.beforeSeq !== undefined ? 'seq DESC, ord DESC' : 'ord DESC'
    const rows = this.db
      // A seq cursor orders by seq (then ord): messages_seq(thread_id, seq) serves that scan, where ORDER BY ord had to
      // sort every row below the cursor in a temp b-tree.
      .query(`SELECT json, seq FROM messages WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`)
      .all(...args, q.limit + 1) as Array<{ json: string; seq: number | null }>
    const hasMore = rows.length > q.limit
    return { messages: rows.slice(0, q.limit).reverse().map(rowMessage), hasMore }
  }

  // ---- outbox ------------------------------------------------------------------------------------------------

  /** `cardId`: the card a card.create row makes, kept beside the JSON so a damaged row still says which card it was. */
  outboxAdd(id: string, type: string, json: string, at: number, cardId?: string) {
    this.db
      .query('INSERT OR IGNORE INTO outbox (id, type, json, created_at, card_id) VALUES (?, ?, ?, ?, ?)')
      .run(id, type, json, at, cardId ?? null)
  }
  outboxGet(
    id: string,
  ): { id: string; type: string; json: string; created_at: number; card_id: string | null } | undefined {
    return (
      (this.db.query('SELECT id, type, json, created_at, card_id FROM outbox WHERE id = ?').get(id) as {
        id: string
        type: string
        json: string
        created_at: number
        card_id: string | null
      } | null) ?? undefined
    )
  }
  outboxDelete(id: string) {
    this.db.query('DELETE FROM outbox WHERE id = ?').run(id)
  }
  outboxAttempt(id: string) {
    this.db.query('UPDATE outbox SET attempts = attempts + 1 WHERE id = ?').run(id)
  }
  outboxList(): Array<{
    id: string
    type: string
    json: string
    attempts: number
    created_at: number
    card_id: string | null
  }> {
    return this.db
      .query('SELECT id, type, json, attempts, created_at, card_id FROM outbox ORDER BY ord')
      .all() as Array<{
      id: string
      type: string
      json: string
      attempts: number
      created_at: number
      card_id: string | null
    }>
  }
  outboxCount(): number {
    return (this.db.query('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n
  }

  // ---- the frames of waiting cards (#2225) -------------------------------------------------------------------

  /**
   * Keeps the `card.create` the relay took, as it was sent, for as long as the card waits: a relay put back to an earlier
   * backup has lost the card, and only this frame can bring it back. Nothing is kept for a card that is no longer pending,
   * and `CardLedger` erases it in the same statement that ends the wait.
   */
  keepCardFrame(cardId: string, json: string) {
    this.db.query("UPDATE cards SET frame_json = ? WHERE id = ? AND state = 'pending'").run(json, cardId)
  }
  /** Keeps the `card.update` that carries a permission card's explanation, as it was sent, for as long as the card waits. */
  keepCardExplain(cardId: string, json: string) {
    this.db.query("UPDATE cards SET explain_json = ? WHERE id = ? AND state = 'pending'").run(json, cardId)
  }
  /**
   * What the relay was given for each card still waiting at `now` (ms), oldest first: its card.create and, once there is one,
   * its explanation. A card past its time is left out, whatever its state says.
   */
  waitingCardFrames(now: number): Array<{ id: string; create: string; explain: string | null }> {
    const rows = this.db
      .query(
        "SELECT id, frame_json, explain_json, expires_at FROM cards WHERE state = 'pending' AND frame_json IS NOT NULL ORDER BY created_at",
      )
      .all() as Array<{ id: string; frame_json: string; explain_json: string | null; expires_at: string }>
    return rows
      .filter((r) => now < Date.parse(r.expires_at))
      .map((r) => ({ id: r.id, create: r.frame_json, explain: r.explain_json }))
  }

  // ---- kv ----------------------------------------------------------------------------------------------------

  kvGet(key: string): string | undefined {
    const r = this.db.query('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | null
    return r?.value
  }
  kvDelete(key: string) {
    this.db.query('DELETE FROM kv WHERE key = ?').run(key)
  }
  /** Every key that starts with `prefix` (compared as plain text: `%` and `_` in it mean themselves). */
  kvKeys(prefix: string): string[] {
    const rows = this.db
      .query('SELECT key FROM kv WHERE substr(key, 1, ?) = ? ORDER BY key')
      .all(prefix.length, prefix) as Array<{ key: string }>
    return rows.map((r) => r.key)
  }
  kvSet(key: string, value: string) {
    this.db
      .query('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }
}

/**
 * The ONE way to open history.sqlite: the live bridge, headless processes and the CLI all
 * call it, so no opener can forget the search index. `install` is a test seam.
 */
export function openHistory(path: string, install: (s: HistoryStore) => void = installSearchIndex): HistoryStore {
  const store = new HistoryStore(path)
  try {
    install(store)
  } catch {
    // An index that cannot install leaves history fully working (search answers search_unavailable).
  }
  return store
}
