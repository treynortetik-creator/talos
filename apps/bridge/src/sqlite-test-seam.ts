// A test-only seam for the bridge's own SQLite files (history.sqlite, the memory index). The bridge test run's preload
// (test/preload.ts) sets synchronous = NORMAL for them, which drops the fsync at every commit: the tests check behaviour (locks,
// transactions, races), not durability. Not OFF: that crashed Bun. The product never sets it: each opener first sets the
// product's own value (FULL with fullfsync, sqlite-sync.ts) and then calls this, so only a test run ends at NORMAL;
// test/sqlite-test-seam.test.ts asserts both. Tests whose point is durability put the product value back for their file
// (test/sqlite-durable.ts).
import type { Database } from 'bun:sqlite'

export const SQLITE_TEST: { synchronous: 'NORMAL' | null } = { synchronous: null }

/** Called right after the bridge opens one of its own SQLite files: nothing at all unless a test run set the seam. */
export function applySqliteTestSeam(db: Database): void {
  if (SQLITE_TEST.synchronous === 'NORMAL') db.exec('PRAGMA synchronous = NORMAL')
}
