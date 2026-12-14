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

const FILE_TABLE = `CREATE TABLE IF NOT EXISTS fts_files (
  media_id TEXT NOT NULL, ord INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY (ord, media_id))`

const SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(
  ${FTS_COLUMNS.join(', ')},
  tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
${FILE_TABLE};
`

export const KV_HWM = 'search_hwm'
export const KV_DIRTY = 'search_dirty' // '1' = rebuild needed, '2' = rebuilding
export const KV_WEEK = 'search_rebuilt_week'

export function ensureSchema(db: Database): void {
  const tables = db.query<{ count: number }, []>(
    "SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('msg_fts', 'fts_files')",
  )
  const shareColumn = db.query("SELECT 1 FROM pragma_table_info('msg_fts') WHERE name = 'share_files'")
  const needsSchema = () => tables.get()?.count !== 2 || !shareColumn.get()
  if (needsSchema()) {
    db.transaction(() => {
      // Another opener may have recovered the tables while we waited for the write lock.
      if (!needsSchema()) return
      // Older indexes combined notes and page text, or kept a shared page's files in `names` and `files`. Rebuild from history under the same recovery marker.
      if (!shareColumn.get()) db.exec('DROP TABLE IF EXISTS msg_fts')
      db.exec(SCHEMA)
      // A repair or a running rebuild can already have queued recovery. Keep that marker without rewriting it.
      db.query(`INSERT OR REPLACE INTO kv (key, value)
        SELECT ?, '1' WHERE EXISTS (SELECT 1 FROM messages)
        AND NOT EXISTS (SELECT 1 FROM kv WHERE key = ? AND value = '1')`).run(KV_DIRTY, KV_DIRTY)
    }).immediate()
  }
  const legacy = db.query("SELECT 1 FROM pragma_table_info('fts_files') WHERE name = 'ord' AND pk = 0")
  if (legacy.get()) {
    db.transaction(() => {
      if (!legacy.get()) return
      db.exec('ALTER TABLE fts_files RENAME TO fts_files_old')
      db.exec(FILE_TABLE)
      db.exec('INSERT INTO fts_files (ord, media_id, state) SELECT ord, media_id, state FROM fts_files_old')
      db.exec('DROP TABLE fts_files_old')
      // Rediscover references the single-media key used to suppress. Preserve completed reads.
      db.exec("DELETE FROM kv WHERE key = 'search_files_hwm'")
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
