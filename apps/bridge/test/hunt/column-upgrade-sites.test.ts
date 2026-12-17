// The other column upgrades that share history.sqlite or the peer/worker ledgers with a second process: the same race as
// history-upgrade-race.test.ts (another opener has added the column in an open write transaction), one test per site.
// Each must open without "duplicate column name". (PeerLedger and FleetFollower are not listed: the first already opens a write
// transaction before its column upgrades, and the second already tolerated the duplicate, so a test there cannot go red.)
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TermAudit } from '../../src/term/audit.ts'
import { UndoPoints } from '../../src/undo/points.ts'
import { HandoffLedger } from '../../src/worker/handoff.ts'

/** Another process in the middle of the same upgrade: it has added the column and commits a moment later. */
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

type Site = {
  name: string
  table: string
  column: string
  ddl: string
  open: (db: Database) => void
}

const SITES: Site[] = [
  {
    name: 'handoffs.source_message_id',
    table: 'handoffs',
    column: 'source_message_id',
    ddl: 'TEXT',
    open: (db) => void new HandoffLedger(db),
  },
  { name: 'undo_points.why', table: 'undo_points', column: 'why', ddl: 'TEXT', open: (db) => void new UndoPoints(db) },
  {
    name: 'term_audit.bytes_in',
    table: 'term_audit',
    column: 'bytes_in',
    ddl: 'INTEGER NOT NULL DEFAULT 0',
    open: (db) => void new TermAudit(db),
  },
]

for (const s of SITES) {
  test(`${s.name}: a second opener during the upgrade does not crash`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hunt-cols-'))
    const path = join(dir, 'db.sqlite')
    const old = new Database(path)
    s.open(old) // current schema, then taken back to what an older release wrote
    old.exec(`ALTER TABLE ${s.table} DROP COLUMN ${s.column}`)
    old.close()
    const other = await otherOpenerAdding(path, `ALTER TABLE ${s.table} ADD COLUMN ${s.column} ${s.ddl}`)
    const db = new Database(path)
    db.exec('PRAGMA busy_timeout = 5000')
    let err: unknown
    try {
      s.open(db)
    } catch (e) {
      err = e
    }
    db.close()
    await other.exited
    expect(String(err ?? 'opened')).toBe('opened')
  })
}
