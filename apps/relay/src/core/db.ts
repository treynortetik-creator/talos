// SQLite (WAL) for the relay. One file, `relay.sqlite`, in DATA_DIR; media lives next to it in `media/`.
// Before pending migrations run, the file is snapshotted (snapshot.ts) under SQLite's exclusive lock; a failed migration
// puts it back (nothing half-migrated). A database another process has open is never migrated.
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { type MigrateOptions, migrate } from '../migrate.ts'
import {
  copyForVersion,
  DatabaseBusyError,
  lockDatabase,
  pruneSnapshots,
  rollbackTo,
  SNAPSHOT_KEEP,
  type Snapshot,
  type SnapshotLog,
  type SnapshotOptions,
  SnapshotSpaceError,
  takeSnapshot,
  unlockDatabase,
} from '../snapshot.ts'
import { RELEASE, VERSION } from '../version.ts'

export type OpenOptions = {
  migrate?: MigrateOptions
  snapshot?: Partial<SnapshotOptions>
  migrationWaitMs?: number
}

/** Taken by this boot's openDatabase, for the start-up check that may still need it. */
const bootSnapshots = new WeakMap<Database.Database, { snap: Snapshot; log: SnapshotLog }>()

/** A rollback that itself fails must not hide the error that caused it: say so and let the caller rethrow the first one. */
function tryRollback(run: () => void, log: SnapshotLog): void {
  try {
    run()
  } catch {
    log('warn', 'database rollback failed; the database was left as it is')
  }
}

// Changing journal mode can return SQLITE_BUSY without waiting for SQLite's busy timeout.
function enableWal(db: Database.Database): void {
  for (let attempt = 0; ; attempt++) {
    try {
      db.pragma('journal_mode = WAL')
      return
    } catch (e) {
      if (attempt >= 10 || (e as { code?: string }).code !== 'SQLITE_BUSY') throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
}

export function openDatabase(dataDir: string, opts: OpenOptions = {}): Database.Database {
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(join(dataDir, 'media'), { recursive: true })
  const db = new Database(join(dataDir, 'relay.sqlite'))
  const log: SnapshotLog = opts.snapshot?.log ?? (() => {})
  const snapshot = { version: RELEASE ?? VERSION, ...opts.snapshot, log }
  let snap: Snapshot | undefined
  let locked = false
  try {
    enableWal(db)
    db.pragma('synchronous = NORMAL')
    db.pragma('foreign_keys = ON')
    db.pragma('busy_timeout = 5000')
    const hasTable = (name: string) => db.prepare("select 1 from sqlite_master where type='table' and name=?").get(name)
    const empty = () => !hasTable('_migrations') || !db.prepare('select 1 from _migrations limit 1').get()
    // Serialize two first starts before reading the list of applied files.
    if (empty()) {
      db.exec('BEGIN IMMEDIATE')
      if (!empty()) db.exec('ROLLBACK')
    }
    const fresh = db.inTransaction
    const update = !fresh && hasTable('core_state') ? copyForVersion(db, dataDir, snapshot) : undefined
    migrate(db, {
      ...opts.migrate,
      beforeApply: (d) => {
        if (!fresh) {
          lockDatabase(d, opts.migrationWaitMs ?? 30_000)
          locked = true
          // The old server could still write during the update copy. Replace it under the lock.
          if (update) rmSync(update.path, { force: true })
          snap = takeSnapshot(d, dataDir, snapshot)
          log('info', 'database snapshot written before migrating', { snapshot: snap.name, holds: snap.holds })
          d.exec('BEGIN IMMEDIATE')
        }
        opts.migrate?.beforeApply?.(d)
      },
    })
    if (db.inTransaction) db.exec('COMMIT')
    if (fresh && hasTable('core_state')) copyForVersion(db, dataDir, snapshot, true)
    if (update && !snap) log('info', 'Database backup saved.', { snapshot: update.name, holds: update.holds })
  } catch (e) {
    if (e instanceof DatabaseBusyError) log('warn', 'another process has the database open; not migrating')
    else if (e instanceof SnapshotSpaceError) log('warn', 'not enough free disk space for a snapshot; not migrating')
    if (db.inTransaction) tryRollback(() => db.exec('ROLLBACK'), log)
    if (snap && locked) {
      const s = snap
      tryRollback(() => rollbackTo(s, log, 'migration failed', db), log)
    }
    try {
      db.close() // a no-op after a restore
    } catch {
      // already closed
    }
    throw e
  }
  if (snap) {
    unlockDatabase(db)
    pruneSnapshots(dataDir, snapshot.keep ?? SNAPSHOT_KEEP, snap.name, snapshot.version)
    bootSnapshots.set(db, { snap, log })
  }
  return db
}

/**
 * The start-up check failed after this boot migrated: take the exclusive lock again and put the snapshot back. Closes `db`
 * either way. When another process opened the database since, nothing is restored (it may be writing). A no-op beyond the close
 * when this boot took no snapshot.
 */
export function rollbackFailedStart(db: Database.Database, why: string): void {
  const boot = bootSnapshots.get(db)
  bootSnapshots.delete(db)
  if (boot) {
    const { snap, log } = boot
    try {
      lockDatabase(db)
      rollbackTo(snap, log, why, db)
    } catch (e) {
      log(
        'warn',
        e instanceof DatabaseBusyError
          ? 'another process has the database open; not restoring'
          : 'database rollback failed; the database was left as it is',
      )
    }
  }
  try {
    db.close()
  } catch {
    // already closed
  }
}
