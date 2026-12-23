// The one helper every column upgrade goes through (WorkerStore is the caller with a backfill): the backfill runs with the ALTER,
// in the same transaction, and never again.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { addColumnIfMissing } from '../src/sqlite-add-column.ts'

const BACKFILL = 'UPDATE t SET seen_at = at WHERE seen_at IS NULL'
const upgrade = (db: Database) => addColumnIfMissing(db, 't', 'seen_at', 'INTEGER', BACKFILL)
const cols = (db: Database) => (db.query('PRAGMA table_info(t)').all() as { name: string }[]).map((c) => c.name)

function oldDb(): Database {
  const db = new Database(':memory:')
  db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, at INTEGER NOT NULL); INSERT INTO t VALUES ('old', 5)")
  return db
}

test('a new column is filled for the rows already there, and a later open leaves newer empty rows alone', () => {
  const db = oldDb()
  upgrade(db)
  db.exec("INSERT INTO t(id, at) VALUES ('new', 6)")
  upgrade(db)
  expect(db.query('SELECT id, seen_at FROM t ORDER BY at').all()).toEqual([
    { id: 'old', seen_at: 5 },
    { id: 'new', seen_at: null },
  ])
})

test('a backfill that fails takes the column back with it, so the next open does both', () => {
  const db = oldDb()
  db.exec("CREATE TRIGGER stop BEFORE UPDATE ON t BEGIN SELECT RAISE(ABORT, 'stopped'); END")
  expect(() => upgrade(db)).toThrow('stopped')
  expect(cols(db)).not.toContain('seen_at')
  db.exec('DROP TRIGGER stop')
  upgrade(db)
  expect(db.query('SELECT seen_at FROM t').all()).toEqual([{ seen_at: 5 }])
})
