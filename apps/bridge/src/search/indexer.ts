// The history indexer (docs/V2-FEATURES.md V3.1 isolation rules). It listens to HistoryStore.onWrite, so the message row is
// already written when it runs: committed, or inside the writer's own transaction, which then keeps or drops the index row with
// it. It applies each change in its own transaction (a savepoint in that case) inside try/catch; on any error that rolls back
// alone and `search_dirty=1` is set (in its own try), so a message write can never fail because of search. A reconcile pass
// (live bridge, 30 s) catches whatever the listener missed.
import type { Database } from 'bun:sqlite'
import type { MessageT } from '@talos-app/protocol'
import type { HistoryStore, HistoryWrite } from '../history-store.ts'
import { columnsOf } from './columns.ts'
import { isTextAttachment, KV_FILES_HWM, queueFile } from './files.ts'
import { ensureSchema, KV_DIRTY, KV_HWM, KV_WEEK } from './schema.ts'

export const RECONCILE_BATCH = 500
/** The pause between two reindex passes: longer than the bundled SQLite's busy handler sleeps between tries (100 ms at most). */
export const REINDEX_YIELD_MS = 120

export type IndexLog = { warn(msg: string, f?: Record<string, unknown>): void }
const noLog: IndexLog = { warn() {} }

export class SearchIndexer {
  readonly db: Database
  constructor(
    private readonly store: HistoryStore,
    private readonly log: IndexLog = noLog,
  ) {
    this.db = store.db
  }

  /** The `onWrite` listener. Never throws. */
  readonly listen = (ev: HistoryWrite): void => {
    try {
      if (ev.op === 'prune') {
        this.afterPrune()
        return
      }
      // The row as it is stored now, not the message this write carried: another connection may have changed it between a
      // commit and this callback, and an older copy would replace the newer one in the index.
      const row = this.db.query('SELECT ord, json FROM messages WHERE ord = ?').get(ev.ord) as {
        ord: number
        json: string
      } | null
      if (!row) return // pruned since: the prune callback drops its index row
      const msg = this.parse(row)
      if (msg) this.upsert(ev.ord, msg, true)
    } catch (e) {
      this.markDirty(e)
    }
  }

  // ---- state in the kv table (each call guarded: the kv write must not be the thing that throws) --------------------

  hwm(): number {
    return Number(this.store.kvGet(KV_HWM) ?? 0) || 0
  }
  dirty(): '' | '1' | '2' {
    const v = this.store.kvGet(KV_DIRTY)
    return v === '1' || v === '2' ? v : ''
  }
  markDirty(cause?: unknown) {
    try {
      this.store.kvSet(KV_DIRTY, '1')
    } catch {
      // the store is the thing that is broken; the weekly rebuild and the high-water mark still cover it
    }
    try {
      this.log.warn('search index write failed; rebuild queued', {
        error: cause ? (cause as Error).message : undefined,
      })
    } catch {
      // logging must not throw either
    }
  }

  /** Rows in `messages` the index has not reached (the "indexing" state of the results). */
  behind(): number {
    const r = this.db.query('SELECT COUNT(*) AS n FROM messages WHERE ord > ?').get(this.hwm()) as { n: number }
    return r.n
  }

  // ---- writes ----------------------------------------------------------------------------------------------------

  /**
   * Delete the rowid, then insert, in one WRITE transaction (BEGIN IMMEDIATE). Keeps the `files` column the file indexer filled.
   * Started as a read (a deferred transaction), its first write would get SQLITE_BUSY at once while another process held the
   * lock, never waiting the busy timeout, and the failure would mark the index dirty (a rebuild from scratch) for nothing.
   * Inside reconcile's own write transaction it is a savepoint, as before.
   */
  upsert(ord: number, msg: MessageT, advance: boolean) {
    const c = columnsOf(msg)
    this.db
      .transaction(() => {
        const old = this.db.query('SELECT files, share_files FROM msg_fts_v2 WHERE rowid = ?').get(ord) as {
          files: string
          share_files: string
        } | null
        // Read text sits in one of two columns by whether the message is a share now, so an edit moves it.
        const pooled = [old?.files, old?.share_files].filter(Boolean).join('\n')
        const kept = this.syncFiles(ord, msg, pooled)
        const files = msg.share_content ? '' : kept
        const shareFiles = msg.share_content ? kept : ''
        this.db.query('DELETE FROM msg_fts_v2 WHERE rowid = ?').run(ord)
        if (c.text || c.share || c.transcript || c.names || c.share_names || c.card || files || shareFiles)
          this.db
            .query(
              'INSERT INTO msg_fts_v2 (rowid, text, share, transcript, names, files, card, share_names, share_files) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .run(ord, c.text, c.share, c.transcript, c.names, files, c.card, c.share_names, shareFiles)
      })
      .immediate()
    if (advance) this.advanceTo(ord)
  }

  private syncFiles(ord: number, msg: MessageT, files: string): string {
    // Discovery will pick up newer rows, but it never revisits an edited row behind its cursor.
    if (!files && ord > Number(this.store.kvGet(KV_FILES_HWM) ?? 0)) return ''
    const additions = new Set((msg.attachments ?? []).filter(isTextAttachment).map((a) => a.media_id))
    const known = this.db.query('SELECT media_id, state FROM fts_files_v2 WHERE ord = ?').all(ord) as Array<{
      media_id: string
      state: string
    }>
    let removedText = false
    for (const { media_id, state } of known) {
      if (additions.delete(media_id)) continue
      this.db.query('DELETE FROM fts_files_v2 WHERE ord = ? AND media_id = ?').run(ord, media_id)
      if (state === 'done') removedText = true
    }
    for (const id of additions) {
      if (typeof id === 'string') queueFile(this.db, ord, id)
    }
    if (!removedText) return files
    // Indexed contents share one column, so rebuild it from the surviving files.
    this.db.query("UPDATE fts_files_v2 SET state = 'pending' WHERE ord = ? AND state = 'done'").run(ord)
    return ''
  }

  /**
   * Parses a stored row. One that is unreadable JSON, or parses into a shape the indexer cannot use (`attachments: [null]`),
   * is skipped and logged by row number (never text), so one bad row cannot keep the index dropping itself.
   */
  private parse(r: { ord: number; json: string }): MessageT | null {
    try {
      const m = JSON.parse(r.json) as MessageT
      this.checkShape(m)
      return m
    } catch {
      this.skipped(r.ord)
      return null
    }
  }

  /** Throws when `columnsOf` / the file bookkeeping would. */
  private checkShape(m: MessageT) {
    if (!m || typeof m !== 'object' || typeof m.id !== 'string') throw new TypeError('not a message')
    columnsOf(m)
    for (const a of m.attachments ?? []) isTextAttachment(a)
  }

  private skipped(ord: number) {
    try {
      this.log.warn('search index skipped an unreadable row', { ord })
    } catch {
      // logging must not throw
    }
  }

  /**
   * Moves the high-water mark to `ord` only when no row lies between it and `ord`: a row committed but never indexed
   * (a crash between commit and index) must stay above the mark so reconcile finds it. The read, the checks and the write
   * all run in ONE write transaction (BEGIN IMMEDIATE), and the move is skipped while a rebuild is queued or running
   * (`search_dirty` set). A reindex in another process that wiped the table and rewound the mark wins; this listener
   * never writes a stale mark back over it (the rebuild's own passes index this row).
   */
  private advanceTo(ord: number) {
    try {
      this.db
        .transaction(() => {
          if (this.dirty() !== '') return
          const hwm = this.hwm()
          if (ord <= hwm) return
          const gap = this.db.query('SELECT 1 FROM messages WHERE ord > ? AND ord < ? LIMIT 1').get(hwm, ord)
          if (gap) return
          this.store.kvSet(KV_HWM, String(ord))
        })
        .immediate()
    } catch {
      // reconcile will redo it
    }
  }

  fileDownloaded(mediaId: string) {
    try {
      this.db.query("UPDATE fts_files_v2 SET state = 'pending' WHERE media_id = ? AND state = 'skipped'").run(mediaId)
    } catch (e) {
      this.markDirty(e)
    }
  }

  private afterPrune() {
    this.db.transaction(() => {
      this.db.exec('DELETE FROM msg_fts_v2 WHERE rowid NOT IN (SELECT ord FROM messages)')
      this.db.exec('DELETE FROM fts_files_v2 WHERE ord NOT IN (SELECT ord FROM messages)')
    })()
  }

  // ---- reconcile (live bridge tick) ------------------------------------------------------------------------------

  /**
   * One pass: index rows above the high-water mark (500 per pass); rebuild when dirty; a weekly rebuild (Sunday 03:00
   * local). Returns true while there is more to do (the caller ticks again soon).
   */
  reconcile(now: Date = new Date()): boolean {
    try {
      this.maybeWeekly(now)
      // 1. A cheap look with no lock: nothing to do means no write lock taken every 30 s.
      const d0 = this.dirty()
      const h0 = this.hwm()
      const waiting = this.nextRows(h0, 1)
      if (d0 === '' && waiting.length === 0) return false
      // 2. The wipe, the rows and the mark all happen in ONE write transaction (BEGIN IMMEDIATE), with the state read again
      //    inside it. A second process (the CLI's reindex, another bridge) that moved the mark or wiped the table since
      //    step 1 makes this pass back off and run again; nobody can save a stale mark over a newer wipe.
      return this.db
        .transaction((): boolean => {
          if (this.dirty() !== d0 || this.hwm() !== h0) return true // state moved under us: look again
          if (d0 === '1') this.startRebuild()
          const rows = this.nextRows(this.hwm(), RECONCILE_BATCH)
          for (const r of rows) {
            const m = this.parse(r)
            if (m) this.upsert(r.ord, m, false)
          }
          if (rows.length) this.store.kvSet(KV_HWM, String((rows[rows.length - 1] as { ord: number }).ord))
          if (rows.length === RECONCILE_BATCH) return true
          if (this.dirty() === '2') this.store.kvDelete(KV_DIRTY) // the rebuild caught up
          return false
        })
        .immediate()
    } catch (e) {
      this.markDirty(e)
      return false
    }
  }

  private nextRows(after: number, limit: number): Array<{ ord: number; json: string }> {
    return this.db
      .query('SELECT ord, json FROM messages WHERE ord > ? ORDER BY ord LIMIT ?')
      .all(after, limit) as Array<{ ord: number; json: string }>
  }

  private maybeWeekly(now: Date) {
    if (now.getDay() !== 0 || now.getHours() !== 3) return
    const key = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    if (this.store.kvGet(KV_WEEK) === key) return
    this.store.kvSet(KV_WEEK, key)
    this.store.kvSet(KV_DIRTY, '1')
  }

  /** Drops the table, recreates it and rewinds the mark; the following passes refill it 500 rows at a time. */
  private startRebuild() {
    this.db.transaction(() => {
      this.db.exec('DROP TABLE IF EXISTS msg_fts_v2')
      ensureSchema(this.db)
      this.db.exec('DELETE FROM fts_files_v2')
    })()
    this.store.kvDelete(KV_FILES_HWM)
    this.store.kvSet(KV_HWM, '0')
    this.store.kvSet(KV_DIRTY, '2')
  }

  /**
   * `talos-app search reindex`: marks the index dirty and runs the same 500-row passes the live bridge runs, with a pause
   * between them, so a live write waits about one pass. The pause is longer than the busy handler of the SQLite bun bundles
   * sleeps between two tries (it polls, backing off to 100 ms): one write waiting on this lock gets a try in every gap. A gap
   * shorter than that (it was 2 ms) let a waiting write sleep through every one and fail at its busy timeout (seen on Linux,
   * where each pass is slower: SQLITE_BUSY in the bridge's own write). What it does not cover: a single pass longer than the
   * writer's 5 s busy timeout, which no pause can.
   * Returns the number of messages in the store.
   */
  async rebuildAll(
    pause: () => Promise<void> = () => new Promise((r) => setTimeout(r, REINDEX_YIELD_MS)),
  ): Promise<number> {
    this.store.kvSet(KV_DIRTY, '1')
    while (this.reconcile()) await pause()
    // a rebuild another process started mid-way is finished by the same passes
    while (this.dirty() !== '' && this.behind() > 0) {
      await pause()
      if (!this.reconcile()) break
    }
    return (this.db.query('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n
  }
}
