// The other column upgrades that share history.sqlite or the peer/worker ledgers with a second process: the same race as
// history-upgrade-race.test.ts (another opener has added the column in an open write transaction), one test per site.
// Each must open without "duplicate column name". PeerLedger has its own test at the end: its constructor takes a write lock for
// fleet_jobs first and lets it go before the peer_messages and peer_outbox upgrades, so an opener that already holds the lock is
// waited out there and never meets those upgrades. FleetFollower's race test is in ../peer/fleet-follower.test.ts.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PeerLedger } from '../../src/peer/ledger.ts'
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

// In the order PeerLedger adds them: each case has the other bridge step in at that column's own check.
const PEER_COLUMNS = {
  peer_messages: ['row_posted'],
  peer_outbox: ['address_approved_at', 'url', 'job', 'thread'],
}

for (const [table, added] of Object.entries(PEER_COLUMNS))
  for (const column of added)
    test(`${table}.${column}: another bridge upgrading between the check and the ALTER does not crash`, () => {
      const path = join(mkdtempSync(join(tmpdir(), 'hunt-cols-')), 'db.sqlite')
      const db = new Database(path)
      const other = new Database(path)
      try {
        const columns = () =>
          (other.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name).sort()
        new PeerLedger(db) // current schema, then taken back to what an older release wrote
        const current = columns()
        for (const c of added) db.exec(`ALTER TABLE ${table} DROP COLUMN ${c}`)
        expect(columns()).toEqual(current.filter((c) => !added.includes(c)))

        // This bridge has added the columns before `column` and has just seen that `column` is missing. Now the other bridge does
        // its whole upgrade, on its own connection.
        let raced = false
        const query = db.query.bind(db)
        db.query = ((sql: string) => {
          if (raced || db.inTransaction || !sql.includes(`table_info(${table})`)) return query(sql)
          const seen = query(sql).all() as { name: string }[]
          if (added.find((c) => !seen.some((s) => s.name === c)) === column) {
            raced = true
            new PeerLedger(other)
          }
          return { all: () => seen }
        }) as typeof db.query

        expect(() => new PeerLedger(db)).not.toThrow()
        expect(raced).toBe(true)
        expect(columns()).toEqual(current)
      } finally {
        db.close()
        other.close()
      }
    })
