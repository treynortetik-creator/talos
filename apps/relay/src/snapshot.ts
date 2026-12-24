// Database snapshots for the relay: one consistent copy of relay.sqlite before pending migrations run, kept beside the
// database, and a way back. Design after T3 Code's service launcher (back up the database before an update, restore it
// when the new version fails, drop the backup once the update holds); here the relay itself takes the copy, with
// `VACUUM INTO` (one read transaction, so writers never tear it) instead of copying files.
// Nothing here touches the live file unless it holds SQLite's exclusive lock on it (`lockDatabase`): another process with the
// database open (an old deploy still draining, a shell on the same volume) makes every step refuse instead of racing it.
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { SEQ_BEFORE_MAC_KEY, WENT_BACK_KEY } from './core/went-back.ts'

export const SNAPSHOT_KEEP = 3
export const SNAPSHOT_DIR = 'snapshots'
const DB_FILE = 'relay.sqlite'
const NAME = /^relay-\d{8}T\d{9}Z-before-v[A-Za-z0-9.-]{1,40}\.sqlite$/
const MIB = 1024 * 1024

/** Fixed message plus string fields: the relay's log never carries an error's own text (core/log-privacy). */
export type SnapshotLog = (level: 'info' | 'warn', msg: string, fields?: Record<string, string>) => void

export type SnapshotOptions = {
  /** The build that is about to migrate (the NEW one); written into the file name as `before-v<version>`. */
  version: string
  /** How many snapshots to keep (newest first). Default 3. */
  keep?: number
  now?: () => Date
  log?: SnapshotLog
  /** Free bytes on the data volume; tests lower it. Default: statfs of the data directory. */
  freeBytes?: () => number
}

export type Snapshot = { dataDir: string; name: string; path: string; holds: string }

/** Another process has the database open: nothing was changed. */
export class DatabaseBusyError extends Error {
  override name = 'DatabaseBusyError'
  constructor() {
    super('another process has the relay database open')
  }
}

/** Not enough free disk for a snapshot, even without the older ones: nothing was deleted to find that out. */
export class SnapshotSpaceError extends Error {
  override name = 'SnapshotSpaceError'
  constructor() {
    super('not enough free disk space for a database snapshot: make the volume bigger, then start the relay again')
  }
}

const snapshotDir = (dataDir: string) => join(dataDir, SNAPSHOT_DIR)
const nameSuffix = (version: string) =>
  `-before-v${version.replace(/[^A-Za-z0-9.-]/g, '-').slice(0, 40) || 'unknown'}.sqlite`

function syncPath(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Takes SQLite's exclusive lock on `db`'s file and keeps it (exclusive locking mode) until `unlockDatabase`. It fails, with
 * nothing changed, when any other connection has the file open, in this process or another.
 */
export function lockDatabase(db: Database.Database): void {
  try {
    db.pragma('busy_timeout = 0')
    // First use in normal mode: a connection that goes exclusive before touching a WAL database keeps its index in memory for good
    // and could never let go of the lock.
    db.prepare('select count(*) from sqlite_master').get()
    db.pragma('locking_mode = EXCLUSIVE')
    db.exec('BEGIN EXCLUSIVE')
    db.exec('COMMIT') // in exclusive mode the lock outlives the transaction
  } catch (e) {
    unlockDatabase(db)
    if (String((e as { code?: unknown }).code).startsWith('SQLITE_BUSY')) throw new DatabaseBusyError()
    throw e
  }
}

export function unlockDatabase(db: Database.Database): void {
  try {
    db.exec('ROLLBACK')
  } catch {
    // no transaction open
  }
  try {
    db.pragma('locking_mode = NORMAL')
    db.pragma('busy_timeout = 5000')
    db.prepare('select count(*) from sqlite_master').get() // the next access lets go of the lock
  } catch {
    // closed, or already gone
  }
}

/** Snapshot names, oldest first (the name starts with a fixed-width UTC stamp, so name order is time order). */
export function listSnapshots(dataDir: string): string[] {
  try {
    return readdirSync(snapshotDir(dataDir))
      .filter((f) => NAME.test(f))
      .sort()
  } catch {
    return []
  }
}

/** Bytes the snapshots directory takes (temporary files included): it counts toward the volume's soft cap. */
export function snapshotBytes(dataDir: string): number {
  let total = 0
  try {
    for (const f of readdirSync(snapshotDir(dataDir))) total += statSync(join(snapshotDir(dataDir), f)).size
  } catch {
    // no directory yet
  }
  return total
}

/** The last migration a snapshot holds, as `module/name`, read from the snapshot itself. */
export function lastMigrationOf(file: string): string {
  const db = new Database(file, { readonly: true })
  try {
    return lastMigration(db)
  } finally {
    db.close()
  }
}

function lastMigration(db: Database.Database): string {
  try {
    const row = db.prepare('select module, name from _migrations order by rowid desc limit 1').get() as
      | { module: string; name: string }
      | undefined
    return row ? `${row.module}/${row.name}` : 'none'
  } catch {
    return 'unknown'
  }
}

/** What a snapshot holds, or undefined when it is damaged or not a relay database (an empty file opens fine, too). */
function soundSnapshot(file: string): string | undefined {
  try {
    const db = new Database(file, { readonly: true })
    try {
      const holds = lastMigration(db)
      return holds !== 'unknown' && db.pragma('quick_check', { simple: true }) === 'ok' ? holds : undefined
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/**
 * The snapshots that may go when space is short, oldest first. These stay, all sound ones: the newest; the newest from before
 * the live database's last migration; and the oldest made for the version that is starting (starts killed in different
 * migrations of one update each leave a copy of a half-updated state, and those must not push out the way back). A damaged one
 * is never counted as any of these, and is left alone.
 */
function spareSnapshots(db: Database.Database, dataDir: string, version: string): string[] {
  const live = lastMigration(db)
  const spare: string[] = []
  let newest = false
  let before = false
  let first: string | undefined
  for (const name of listSnapshots(dataDir).reverse()) {
    const holds = soundSnapshot(join(snapshotDir(dataDir), name))
    if (holds === undefined) continue
    if (name.endsWith(nameSuffix(version))) first = name
    if (newest && (before || holds === live)) spare.unshift(name)
    newest = true
    before ||= holds !== live
  }
  return spare.filter((name) => name !== first)
}

/**
 * The volume is nearly full (core/runtime.ts): half-written copies and every spare snapshot go, by the rule above, so the way back
 * from the last update stays. Called while this process has the database open, so no start can be writing a copy (`removeUnfinished`).
 */
export function freeSpareSnapshots(
  db: Database.Database,
  dataDir: string,
  version: string,
  log: SnapshotLog = () => {},
): void {
  removeUnfinished(dataDir)
  for (const name of spareSnapshots(db, dataDir, version)) {
    rmSync(join(snapshotDir(dataDir), name), { force: true })
    log('info', 'old database snapshot deleted: the volume is nearly full', { snapshot: name })
  }
}

/**
 * Makes sure the next snapshot fits. When it does not, half-written copies go, then the oldest spare snapshots, one at a time and
 * only until it fits; none goes when all of them together would not be enough. Called with the exclusive lock held.
 */
function makeRoom(db: Database.Database, dataDir: string, opts: SnapshotOptions): void {
  const pages = Number(db.pragma('page_count', { simple: true }))
  const size = pages * Number(db.pragma('page_size', { simple: true }))
  const need = Math.ceil(size * 1.2) + 16 * MIB // the copy is never larger than the file; the margin covers the rename and the migration's own growth
  const free = (): number => {
    if (opts.freeBytes) return opts.freeBytes()
    const st = statfsSync(dataDir)
    return Number(st.bavail) * Number(st.bsize)
  }
  if (free() >= need) return
  removeUnfinished(dataDir)
  const spare = free() >= need ? [] : spareSnapshots(db, dataDir, opts.version)
  const path = (name: string) => join(snapshotDir(dataDir), name)
  if (free() + spare.reduce((n, name) => n + statSync(path(name)).size, 0) < need) throw new SnapshotSpaceError()
  for (const name of spare) {
    if (free() >= need) return
    rmSync(path(name))
    opts.log?.('info', 'oldest database snapshot deleted to make room for a new one', { snapshot: name })
  }
  if (free() < need) throw new SnapshotSpaceError()
}

/**
 * Writes `snapshots/relay-<utc stamp>-before-v<version>.sqlite` from the open database: written under a temporary name,
 * synced, then renamed, so a snapshot file is always whole. When the volume is short of space, older snapshots make room
 * (`makeRoom`), or it refuses (SnapshotSpaceError). Otherwise `pruneSnapshots` deletes old ones once the migration has held.
 */
export function takeSnapshot(db: Database.Database, dataDir: string, opts: SnapshotOptions): Snapshot {
  const dir = snapshotDir(dataDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  makeRoom(db, dataDir, opts)
  const stamp = (opts.now?.() ?? new Date()).toISOString().replace(/[-:.]/g, '')
  const name = `relay-${stamp}${nameSuffix(opts.version)}`
  const path = join(dir, name)
  const tmp = join(dir, `.${name}.tmp`)
  rmSync(tmp, { force: true })
  try {
    db.prepare('VACUUM INTO ?').run(tmp)
    chmodSync(tmp, 0o600)
    syncPath(tmp)
    renameSync(tmp, path)
    syncPath(dir)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
  return { dataDir, name, path, holds: lastMigrationOf(path) }
}

/**
 * Deletes the temporary files of starts that were killed while copying. Only safe while this process has the database open and
 * read: a start that is writing a copy holds the exclusive lock.
 */
export function removeUnfinished(dataDir: string): void {
  try {
    for (const f of readdirSync(snapshotDir(dataDir)))
      if (/^\..*\.tmp(-journal)?$/.test(f)) rmSync(join(snapshotDir(dataDir), f), { force: true })
  } catch {
    // no directory
  }
}

/**
 * Keeps `protect` (the snapshot this boot just wrote: never deleted, whatever the clock said when older ones were named) plus
 * the newest others, `keep` files in all. Temporary files left by a crash go too.
 */
export function pruneSnapshots(dataDir: string, keep: number, protect?: string): void {
  const room = Math.max(0, Math.max(1, keep) - (protect ? 1 : 0))
  const others = listSnapshots(dataDir).filter((n) => n !== protect)
  for (const old of others.slice(0, Math.max(0, others.length - room)))
    rmSync(join(snapshotDir(dataDir), old), { force: true })
  removeUnfinished(dataDir)
}

function eventSeq(db: Database.Database): number {
  try {
    const row = db.prepare("select seq from sqlite_sequence where name = 'core_events'").get() as
      | { seq: number }
      | undefined
    const max = db.prepare('select max(seq) n from core_events').get() as { n: number | null } | undefined
    return Math.max(row?.seq ?? 0, max?.n ?? 0)
  } catch {
    return 0 // no such table: nothing was issued
  }
}

/**
 * What the live database knows about having been put back to an earlier backup itself (core/went-back.ts) goes with its
 * numbering: the restored file would otherwise hide a restore the Mac has not heard of, or forget a stretch a phone is still in.
 * A live database too damaged to say carries nothing: it must not stop the restore.
 */
function carryWentBack(live: Database.Database, db: Database.Database): void {
  const read = (key: string) =>
    live.prepare('select value from core_state where key = ?').get(key) as { value: Buffer } | undefined
  let stretches: { value: Buffer } | undefined
  let before: { value: Buffer } | undefined
  try {
    stretches = read(WENT_BACK_KEY)
    before = read(SEQ_BEFORE_MAC_KEY)
  } catch {
    return
  }
  if (db.prepare("select 1 from sqlite_master where type = 'table' and name = 'core_state'").get() === undefined) return
  const write = db.prepare('insert or replace into core_state (key, value) values (?, ?)')
  if (stretches) write.run(WENT_BACK_KEY, stretches.value)
  if (before) write.run(SEQ_BEFORE_MAC_KEY, before.value)
  else db.prepare('delete from core_state where key = ?').run(SEQ_BEFORE_MAC_KEY) // the snapshot's own is out of date
}

/** Raises the `core_events` AUTOINCREMENT counter in the file at `path` to at least the live database's. */
function carrySeqForward(live: Database.Database | undefined, path: string): void {
  if (!live) return
  const issued = eventSeq(live)
  if (issued <= 0) return
  const db = new Database(path)
  try {
    const has = db.prepare("select 1 from sqlite_master where type = 'table' and name = 'core_events'").get()
    if (!has) return
    carryWentBack(live, db)
    if (eventSeq(db) < issued) {
      const set = db.prepare("update sqlite_sequence set seq = ? where name = 'core_events'").run(issued)
      if (set.changes === 0) db.prepare("insert into sqlite_sequence (name, seq) values ('core_events', ?)").run(issued)
    }
    db.pragma('wal_checkpoint(TRUNCATE)')
    db.pragma('journal_mode = DELETE')
  } finally {
    db.close()
  }
}

/**
 * Checks the snapshot, then swaps it in for the live file. `locked` holds the exclusive lock and is closed here. With `move` the
 * snapshot itself becomes the live file, which needs no room for one more copy; it keeps its name until that one rename.
 */
function swapIn(locked: Database.Database | undefined, dataDir: string, name: string, move = false): void {
  const source = join(snapshotDir(dataDir), name)
  const check = new Database(source, { fileMustExist: true }) // not read-only: a killed move may have left a journal to undo
  try {
    if (check.pragma('quick_check', { simple: true }) !== 'ok')
      throw new Error(`snapshot ${name} failed its check, nothing restored`)
  } finally {
    check.close()
  }
  const live = join(dataDir, DB_FILE)
  const inPlace = move && statSync(source).dev === statSync(dataDir).dev // a rename cannot cross volumes
  const tmp = inPlace ? source : `${live}.restoring`
  if (!inPlace) copyFileSync(source, tmp)
  chmodSync(tmp, 0o600)
  // Never hand out a seq a device may already have counted: the restored database keeps its own history, but its next seq
  // starts past the highest one the replaced database ever issued, so a phone's catch-up cannot skip rows stored later.
  carrySeqForward(locked, tmp)
  syncPath(tmp)
  // Out of WAL mode while the lock is held: SQLite checkpoints and removes -wal and -shm itself, and the connection that
  // still holds the old file cannot write into the new one. A stale WAL must never meet another main file.
  if (locked) locked.pragma('journal_mode = DELETE')
  rmSync(`${live}-wal`, { force: true })
  rmSync(`${live}-shm`, { force: true })
  try {
    renameSync(tmp, live)
  } catch (e) {
    if (!inPlace || (e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    // Two mounts of one volume report the same device, yet a rename between them fails.
    const copy = `${live}.restoring`
    copyFileSync(source, copy)
    chmodSync(copy, 0o600)
    syncPath(copy)
    renameSync(copy, live)
  }
  syncPath(dataDir)
  locked?.close()
}

/**
 * Replaces relay.sqlite with a snapshot. Refuses (DatabaseBusyError, nothing touched) when any other connection has the
 * database open: the exclusive lock is held through the swap. A missing live file is simply replaced.
 */
export function restoreSnapshot(dataDir: string, name: string): void {
  if (!NAME.test(name)) throw new Error(`not a snapshot name: ${name}`)
  const live = join(dataDir, DB_FILE)
  if (!existsSync(live)) {
    swapIn(undefined, dataDir, name)
    return
  }
  const db = new Database(live, { fileMustExist: true, timeout: 0 })
  try {
    lockDatabase(db)
    swapIn(db, dataDir, name)
  } catch (e) {
    try {
      db.close()
    } catch {
      // already closed by the swap
    }
    throw e
  }
}

/**
 * The relay's own boot-time rollback. `locked` is the open connection that holds the exclusive lock (closed here). The
 * snapshot becomes the live file (moved, so it works on a nearly full volume), and older ones stay in the rotation.
 */
export function rollbackTo(snap: Snapshot, log: SnapshotLog, why: string, locked: Database.Database): void {
  swapIn(locked, snap.dataDir, snap.name, true)
  rmSync(snap.path, { force: true })
  log('warn', `${why}; database restored from its snapshot, exiting`, { snapshot: snap.name, holds: snap.holds })
}

/** `snapshots` lists, `restore-snapshot [name]` restores the newest or the named one. Returns the exit code. */
export function snapshotCommand(args: string[], dataDir: string, out: (line: string) => void): number {
  const [cmd, name] = args
  const names = listSnapshots(dataDir)
  if (cmd === 'snapshots') {
    for (const n of names) out(`${n}  holds ${lastMigrationOf(join(snapshotDir(dataDir), n))}`)
    if (names.length === 0) out('no snapshots')
    return 0
  }
  const target = name ?? names[names.length - 1]
  if (!target || !names.includes(target)) {
    out(`no such snapshot${name ? `: ${name}` : ''} (try: snapshots)`)
    return 1
  }
  try {
    restoreSnapshot(dataDir, target)
  } catch (e) {
    if (e instanceof DatabaseBusyError) {
      out(
        'the relay database is in use: stop the relay (and anything else using it) and run this again; nothing was changed',
      )
      return 1
    }
    throw e
  }
  const holds = lastMigrationOf(join(dataDir, DB_FILE))
  out(
    `restored ${target}; its last migration is ${holds}. Start the build that ran before the failed update, not the one named in the file`,
  )
  return 0
}
