import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { WorkerStore } from '../src/worker/store.ts'

describe('WorkerStore migration', () => {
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
})
