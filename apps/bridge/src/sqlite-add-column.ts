import type { Database } from 'bun:sqlite'

/**
 * Adds a column an older database lacks. Several bridge processes open one file (the hub, a lead's worker, a hook, the CLI), so the
 * check and the ALTER run in one write transaction: a second opener waits for the first and then finds the column. A plain read first,
 * so an open that finds it (every open after the first) takes no write lock. A "duplicate column name" is a success.
 * `backfill` fills the new column for the rows already there, in that same transaction: a crash between them leaves neither. It must
 * only touch rows with no value, because it also runs after a "duplicate column name".
 */
export function addColumnIfMissing(db: Database, table: string, column: string, ddl: string, backfill?: string): void {
  const hasCol = () =>
    (db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column)
  if (hasCol()) return
  db.transaction(() => {
    if (hasCol()) return
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
    } catch (e) {
      if (!/duplicate column name/i.test((e as Error).message)) throw e
    }
    if (backfill) db.exec(backfill)
  }).immediate()
}
