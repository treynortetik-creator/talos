import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { applyDurableSync } from '../sqlite-sync.ts'
import { stopKey } from './stop-watch.ts'

// The hook's transcript watcher and the streaming supervisor can see the same final assistant record.
export function claimMainStop(db: Database, key: string, now: number) {
  return db.query('INSERT OR IGNORE INTO kv(key,value) VALUES (?,?)').run(key, String(now)).changes === 1
}
export function claimSdkStop(home: string, session: string | null, uuid: unknown, now: number) {
  if (!session || typeof uuid !== 'string') return true
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readwrite: true })
    db.exec('PRAGMA busy_timeout = 5000')
    applyDurableSync(db)
    return claimMainStop(db, stopKey(session, uuid), now)
  } finally {
    db?.close()
  }
}
