// The Talos server inside the Mac app (`talos-app own-server`) looks after its own database: one that is damaged must not go on answering
// as if all were well. It ends instead and leaves a mark, and the Mac puts the file aside, starts anew and connects its window again
// (own-server-repair.ts in the bridge). launchd starts it again at once: without the mark it would make an empty database and look healthy.
// No other relay does this: there the volume's own backups decide.
import { existsSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'

const LOOK_MS = 5_000

/** Beside the data, so it is there when the whole folder went (`lost` in the bridge's own-server-files.ts). */
const lostMark = (dataDir: string) => `${resolve(dataDir)}-lost`

/** The data was lost and is not put aside yet: nothing may be made in its place. */
export const ownDataLost = (dataDir: string): boolean => existsSync(lostMark(dataDir))

/**
 * "Sign out" in this Mac's window, kept beside the data so it outlives a loss of it: the window doesn't come back without the person's
 * press (`signedOut` in the bridge's own-server-files.ts, which removes it once a window is connected). The returned function takes it back.
 */
export function noteSignOut(dataDir: string): () => void {
  const mark = `${resolve(dataDir)}-signed-out`
  if (existsSync(mark)) return () => {}
  writeFileSync(mark, '', { mode: 0o600, flush: true })
  return () => rmSync(mark, { force: true })
}

/** SQLite's own verdict, on a connection of its own, so nothing comes from this process's memory. A busy file or a full disk is no damage. */
function damaged(file: string): boolean {
  let db: Database.Database | undefined
  try {
    db = new Database(file, { fileMustExist: true })
    if (db.pragma('quick_check(1)', { simple: true }) !== 'ok') return true
    return !db.prepare("select 1 from sqlite_master where name = '_migrations'").get() // emptied
  } catch (e) {
    const code = String((e as { code?: unknown }).code)
    return code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB' || code === 'ENOENT'
  } finally {
    db?.close()
  }
}

/** Leaves the mark and calls `end` once the file is damaged or gone. It is read again only after it changed, which takes a checkpoint or somebody else. */
export function watchOwnData(dataDir: string, end: () => void): { stop(): void } {
  const file = join(dataDir, 'relay.sqlite')
  let seen = ''
  const look = () => {
    let now = 'gone'
    try {
      const s = statSync(file)
      now = `${s.ino} ${s.size} ${s.mtimeMs}`
    } catch {
      // gone
    }
    if (now === seen) return
    seen = now
    if (now !== 'gone' && !damaged(file)) return
    clearInterval(timer)
    try {
      writeFileSync(lostMark(dataDir), '', { mode: 0o600, flush: true })
    } finally {
      end()
    }
  }
  const timer = setInterval(look, LOOK_MS)
  look()
  return { stop: () => clearInterval(timer) }
}
