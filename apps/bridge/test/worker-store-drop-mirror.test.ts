// R1-9: history.sqlite files written before the Telegram removal still hold mirror_pending / mirror_sent. Opening the
// worker store drops them (and only them), once or many times.
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { WorkerStore } from '../src/worker/store.ts'

const tables = (db: Database) =>
  (db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name)

describe('WorkerStore migration', () => {
  test('drops the old mirror tables, keeps the rest, and is safe to run again', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE mirror_pending (ord INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at INTEGER NOT NULL, frame_id TEXT);
      CREATE TABLE mirror_sent (frame_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      INSERT INTO mirror_pending(text, created_at) VALUES ('old', 1);`)
    const store = new WorkerStore(db)
    expect(store.setCardRaiser('c1', 'trip', 1)).toBe(true)
    expect(tables(db)).not.toContain('mirror_pending')
    expect(tables(db)).not.toContain('mirror_sent')
    expect(tables(db)).toEqual(
      expect.arrayContaining(['worker_routes', 'inbound_claims', 'claim_settled', 'card_raisers']),
    )
    new WorkerStore(db) // a second open
    expect(store.cardRaiser('c1')).toBe('trip')
  })
  test('a card raiser row from before confirmation counts as confirmed; a new one waits for the hub', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE card_raisers (card_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, at INTEGER NOT NULL);
      INSERT INTO card_raisers(card_id, thread_id, at) VALUES ('c_old', 'trip', 5);`)
    const store = new WorkerStore(db)
    const confirmed = (id: string) =>
      (db.query('SELECT confirmed_at AS c FROM card_raisers WHERE card_id = ?').get(id) as { c: number | null }).c
    expect(confirmed('c_old')).toBe(5)
    new WorkerStore(db) // a second open leaves it alone
    expect(confirmed('c_old')).toBe(5)
    store.setCardRaiser('c_new', 'trip', 6)
    expect(confirmed('c_new')).toBeNull()
    store.confirmCardRaiser('c_new', 7)
    expect(confirmed('c_new')).toBe(7)
  })
  test('a migration that stops after adding the column leaves no half-done state, and the next open finishes it', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE card_raisers (card_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, at INTEGER NOT NULL);
      INSERT INTO card_raisers(card_id, thread_id, at) VALUES ('c_old', 'trip', 5);
      CREATE TRIGGER stop_backfill BEFORE UPDATE ON card_raisers BEGIN SELECT RAISE(ABORT, 'stopped'); END;`)
    expect(() => new WorkerStore(db)).toThrow()
    const cols = () => (db.query('PRAGMA table_info(card_raisers)').all() as Array<{ name: string }>).map((c) => c.name)
    expect(cols()).not.toContain('confirmed_at') // the ALTER went back with the failed backfill
    db.exec('DROP TRIGGER stop_backfill')
    const store = new WorkerStore(db)
    expect(store.cardRaiser('c_old')).toBe('trip')
    expect((db.query('SELECT confirmed_at AS c FROM card_raisers').get() as { c: number | null }).c).toBe(5)
  })
  test('an opener that lost the race to add the column carries on', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE card_raisers (card_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, at INTEGER NOT NULL);
      INSERT INTO card_raisers(card_id, thread_id, at) VALUES ('c_old', 'trip', 5);`)
    // the other opener commits its migration (ALTER and backfill, one transaction) between this one's first check and its
    // write transaction: the first check says "missing" once
    const query = db.query.bind(db)
    let lied = false
    ;(db as unknown as { query: typeof db.query }).query = ((sql: string) => {
      if (!lied && sql.includes('table_info(card_raisers)')) {
        lied = true
        db.exec('ALTER TABLE card_raisers ADD COLUMN confirmed_at INTEGER')
        db.exec('UPDATE card_raisers SET confirmed_at = at WHERE confirmed_at IS NULL')
        return { all: () => [{ name: 'card_id' }] }
      }
      return query(sql)
    }) as never
    expect(() => new WorkerStore(db)).not.toThrow()
    expect((db.query('SELECT confirmed_at AS c FROM card_raisers').get() as { c: number | null }).c).toBe(5)
  })
  test('a fresh database never gets them', () => {
    const db = new Database(':memory:')
    new WorkerStore(db)
    expect(tables(db).filter((n) => n.startsWith('mirror_'))).toEqual([])
  })
})

test('confirming a card on a closed store does not throw (the card already went out)', () => {
  const db = new Database(':memory:')
  const store = new WorkerStore(db)
  db.close()
  expect(store.confirmCardRaiser('card-1', 1)).toBe(false)
})
