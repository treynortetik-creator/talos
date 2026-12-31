import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openHistory } from '../../src/history-store.ts'
import { WorkerStore } from '../../src/worker/store.ts'

// Build the empty schema once. Each supervisor gets a separate file, including its own WAL and locks.
let empty: Buffer | undefined
export function seedHistory(home: string) {
  const path = join(home, 'history.sqlite')
  if (empty) return writeFileSync(path, empty, { flag: 'wx' })
  const history = openHistory(path)
  try {
    new WorkerStore(history.db)
    history.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    history.close()
  }
  empty = readFileSync(path)
}
