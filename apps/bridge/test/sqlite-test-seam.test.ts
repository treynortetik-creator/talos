// gate-reads: apps/bridge/src/*
// The product names its own syncing for the bridge's SQLite files (src/sqlite-sync.ts): synchronous = FULL, fullfsync and
// checkpoint_fullfsync ON, the same literal value on every platform (Bun's bundled SQLite on Linux and the system SQLite Bun uses
// on macOS have different defaults, so a default is never trusted). Only the bridge's test run then lowers synchronous to NORMAL
// (src/sqlite-test-seam.ts), and only through the seam.
import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { openHistory } from '../src/history-store.ts'
import { nullLogger } from '../src/log.ts'
import { MemoryBrowser } from '../src/memory/service.ts'
import { claimSdkStop } from '../src/router/main-stop-claim.ts'
import { SQLITE_TEST } from '../src/sqlite-test-seam.ts'
import { tempHome } from './helpers.ts'

const saved = SQLITE_TEST.synchronous
afterEach(() => {
  SQLITE_TEST.synchronous = saved
})
const pragma = (db: Database, name: string) => (db.query(`PRAGMA ${name}`).get() as Record<string, number>)[name]
const syncOf = (db: Database) => ({
  synchronous: pragma(db, 'synchronous'),
  fullfsync: pragma(db, 'fullfsync'),
  checkpoint_fullfsync: pragma(db, 'checkpoint_fullfsync'),
})
/** The product's value, as SQLite reports it back: FULL is 2. */
const PRODUCT = { synchronous: 2, fullfsync: 1, checkpoint_fullfsync: 1 }

function historySync() {
  const s = openHistory(join(tempHome(), 'history.sqlite'))
  try {
    return syncOf(s.db)
  } finally {
    s.close()
  }
}
function memoryIndexSync() {
  const home = tempHome()
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, switchOn: () => true, watch: false })
  try {
    const db = (svc as unknown as { db: Database | null }).db
    if (!db) throw new Error('the memory index did not open')
    return syncOf(db)
  } finally {
    svc.stop()
  }
}

describe('the bridge’s own SQLite files: syncing as the product runs, and in this test run', () => {
  it('as the product runs (the seam unset): FULL, fullfsync and checkpoint_fullfsync on, for both files, on every platform', () => {
    SQLITE_TEST.synchronous = null
    expect(historySync()).toEqual(PRODUCT)
    expect(memoryIndexSync()).toEqual(PRODUCT)
  })
  it('the SDK stop claim uses durable settings on its own write connection', () => {
    const home = tempHome()
    const store = openHistory(join(home, 'history.sqlite'))
    try {
      store.db.exec(`
        CREATE TABLE observed_sync (synchronous INTEGER, fullfsync INTEGER, checkpoint_fullfsync INTEGER);
        CREATE TRIGGER observe_claim AFTER INSERT ON kv BEGIN
          INSERT INTO observed_sync SELECT synchronous, fullfsync, checkpoint_fullfsync
            FROM pragma_synchronous, pragma_fullfsync, pragma_checkpoint_fullfsync;
        END
      `)
      expect(claimSdkStop(home, 'test-session', 'test-record', 1)).toBe(true)
      expect(store.db.query('SELECT * FROM observed_sync').get()).toEqual(PRODUCT)
    } finally {
      store.close()
    }
  })
})
