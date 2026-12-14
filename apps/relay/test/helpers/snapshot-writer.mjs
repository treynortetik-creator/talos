// A writer for the snapshot consistency test: keeps committing transfers between two rows of the database it is given, until told to stop.
// Every commit keeps `a + b = 1000` and bumps `n`, so a copy that tears a commit (or misses WAL pages) shows up.

import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'

const db = new Database(workerData.file)
db.pragma('journal_mode = WAL')
db.pragma('wal_autocheckpoint = 0') // everything stays in the WAL, so a plain file copy of the main file would miss it
db.pragma('busy_timeout = 5000')
const step = db.transaction(() => {
  db.prepare('update acct set v = v - 1 where id = 1').run()
  db.prepare('update acct set v = v + 1 where id = 2').run()
  db.prepare('update acct set v = v + 1 where id = 3').run() // the counter
})
let stop = false
parentPort.on('message', () => {
  stop = true
})
let n = 0
function tick() {
  if (stop) {
    db.close()
    parentPort.postMessage({ done: n })
    return
  }
  for (let i = 0; i < 20; i++) {
    step()
    n++
  }
  if (n === 100) parentPort.postMessage({ ready: n })
  setImmediate(tick)
}
tick()
