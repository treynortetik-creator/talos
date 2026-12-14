// The search index schema (docs/V2-FEATURES.md V3.1). `CREATE ... IF NOT EXISTS`, run by EVERY process that opens the
// store, inside the indexer's own try: a process that opens history.sqlite after the table was dropped recreates it.
import type { Database } from 'bun:sqlite'

/** Highlight order. Both text and share map to the text badge. `share_names` and `share_files` are `names` and `files`
 * for a shared page's attachments; owner-only search excludes all three share columns. rowid = messages.ord. */
export const FTS_COLUMNS = [
  'text',
  'share',
  'transcript',
  'names',
  'files',
  'card',
  'share_names',
  'share_files',
] as const
/** `ORDER BY bm25(...)` weights, same order as FTS_COLUMNS. */
export const BM25_WEIGHTS = '4.0, 4.0, 3.0, 2.0, 1.0, 1.5, 2.0, 1.0'

// Everything this layout owns carries the v2 name: the table (msg_fts_v2), the file list (fts_files_v2) and the kv marks
// (search_hwm_v2, search_dirty_v2, search_files_hwm_v2, search_rebuilt_week_v2). A build from before #1528 (an old CLI next to
// this bridge, or a downgrade and a second upgrade) keeps writing msg_fts, fts_files and the unsuffixed marks. It can then
// move none of this layout's progress: a message it indexed stays above search_hwm_v2 until this build indexes it too, and its
// failure marker queues no rebuild here. Nothing needs dropping on a timer, so two builds never fight over a table.
const FILE_TABLE = `CREATE TABLE IF NOT EXISTS fts_files_v2 (
  media_id TEXT NOT NULL, ord INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY (ord, media_id))`

const SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts_v2 USING fts5(
  ${FTS_COLUMNS.join(', ')},
  tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
${FILE_TABLE};
`

export const KV_HWM = 'search_hwm_v2'
export const KV_DIRTY = 'search_dirty_v2' // '1' = rebuild needed, '2' = rebuilding
export const KV_WEEK = 'search_rebuilt_week_v2'

export function ensureSchema(db: Database): void {
  const tables = db.query<{ count: number }, []>(
    "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('msg_fts_v2', 'fts_files_v2')",
  )
  const shareColumn = db.query("SELECT 1 FROM pragma_table_info('msg_fts_v2') WHERE name = 'share_files'")
  const needsSchema = () => tables.get()?.count !== 2 || !shareColumn.get()
  if (needsSchema()) {
    db.transaction(() => {
      // Another opener may have recovered the tables while we waited for the write lock.
      if (!needsSchema()) return
      // Older indexes combined notes and page text, or kept a shared page's files in `names` and `files`. Rebuild from history under the same recovery marker.
      if (!shareColumn.get()) db.exec('DROP TABLE IF EXISTS msg_fts_v2')
      db.exec(SCHEMA)
      // The first open of this layout drops the pre-#1528 table (and its shadow tables) once: it is dead weight here. Not on
      // later opens: a build that still writes it would lose it every time, and nothing here reads it. The old fts_files
      // stays too; its states describe msg_fts, not this layout.
      db.exec('DROP TABLE IF EXISTS msg_fts')
      // A repair or a running rebuild can already have queued recovery. Keep that marker without rewriting it.
      db.query(`INSERT OR REPLACE INTO kv (key, value)
        SELECT ?, '1' WHERE EXISTS (SELECT 1 FROM messages)
        AND NOT EXISTS (SELECT 1 FROM kv WHERE key = ? AND value = '1')`).run(KV_DIRTY, KV_DIRTY)
    }).immediate()
  }
}

/** Does this SQLite have FTS5? Creates and drops a temp table. */
export function probeFts5(db: Database): boolean {
  try {
    db.exec('CREATE VIRTUAL TABLE temp.fts_probe USING fts5(x)')
    db.exec('DROP TABLE temp.fts_probe')
    return true
  } catch {
    try {
      db.exec('DROP TABLE IF EXISTS temp.fts_probe')
    } catch {
      // nothing to drop
    }
    return false
  }
}
