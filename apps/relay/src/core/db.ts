// SQLite (WAL) for the relay. One file, `relay.sqlite`, in DATA_DIR; media lives next to it in `media/`.
// Before pending migrations run, the file is snapshotted (snapshot.ts) under SQLite's exclusive lock; a failed migration
// puts it back (nothing half-migrated). A database another process has open is never migrated.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { type MigrateOptions, migrate } from '../migrate.ts'
import {
  DatabaseBusyError,
  lockDatabase,
  pruneSnapshots,
  removeUnfinished,
  rollbackTo,
  SNAPSHOT_KEEP,
  type Snapshot,
  type SnapshotLog,
  type SnapshotOptions,
  SnapshotSpaceError,
  takeSnapshot,
  unlockDatabase,
} from '../snapshot.ts'
import { VERSION } from '../version.ts'

export type OpenOptions = {
  migrate?: MigrateOptions
  snapshot?: Partial<SnapshotOptions>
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

export function openDatabase(dataDir: string, opts: OpenOptions = {}): Database.Database {
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(join(dataDir, 'media'), { recursive: true })
  const db = new Database(join(dataDir, 'relay.sqlite'))
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  const log: SnapshotLog = opts.snapshot?.log ?? (() => {})
  const keep = opts.snapshot?.keep ?? SNAPSHOT_KEEP
  let snap: Snapshot | undefined
  let locked = false
  try {
    migrate(db, {
      ...opts.migrate,
      beforeApply: (d) => {
        // A database that never ran a migration is new: nothing to protect.
        const first = (d.prepare('select count(*) as n from _migrations').get() as { n: number }).n === 0
        if (!first) {
          // The lock stays until the migrations are done: an old deploy still writing makes this boot refuse, not race it.
          lockDatabase(d)
          locked = true
          snap = takeSnapshot(d, dataDir, { version: VERSION, ...opts.snapshot, log })
          log('info', 'database snapshot written before migrating', { snapshot: snap.name, holds: snap.holds })
        }
        opts.migrate?.beforeApply?.(d)
      },
    })
  } catch (e) {
    if (e instanceof DatabaseBusyError) log('warn', 'another process has the database open; not migrating')
    else if (e instanceof SnapshotSpaceError) log('warn', 'not enough free disk space for a snapshot; not migrating')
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
    pruneSnapshots(dataDir, keep, snap.name)
    bootSnapshots.set(db, { snap, log })
  } else removeUnfinished(dataDir) // left by a start killed while copying, when the build before it was put back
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
