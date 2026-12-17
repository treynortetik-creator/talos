// Two bridge processes opening an older history.sqlite at once (the hub and a lead's bridge after an update):
// the second one's column upgrade must not throw "duplicate column name".
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HistoryStore } from '../../src/history-store.ts'

/** Another process that is in the middle of the same upgrade: it has added the column and commits a moment later. */
async function otherOpenerAdding(path: string, sql: string): Promise<Bun.Subprocess> {
  const code = `
    const { Database } = require('bun:sqlite')
    const db = new Database(${JSON.stringify(path)})
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    db.exec(${JSON.stringify(sql)})
    console.log('held')
    Bun.sleepSync(400)
    db.exec('COMMIT')
    db.close()
  `
  const p = Bun.spawn(['bun', '-e', code], { stdout: 'pipe', stderr: 'inherit' })
  const reader = p.stdout.getReader()
  const { value } = await reader.read()
  expect(new TextDecoder().decode(value)).toContain('held')
  return p
}

test('history.sqlite from before outbox.attempts: a second opener during the upgrade does not crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hunt-hist-'))
  const path = join(dir, 'history.sqlite')
  new HistoryStore(path).close()
  const old = new Database(path)
  old.exec('ALTER TABLE outbox DROP COLUMN attempts') // a database written before the attempt counter
  old.close()
  const other = await otherOpenerAdding(path, 'ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0')
  let err: unknown
  try {
    new HistoryStore(path).close()
  } catch (e) {
    err = e
  }
  await other.exited
  expect(String(err ?? 'opened')).toBe('opened')
})
