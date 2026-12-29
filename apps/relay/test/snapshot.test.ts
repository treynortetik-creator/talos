import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it, onTestFinished } from 'vitest'
import { openDatabase } from '../src/core/db.ts'
import {
  DatabaseBusyError,
  listSnapshots,
  restoreSnapshot,
  SNAPSHOT_KEEP,
  SnapshotSpaceError,
  takeSnapshot,
} from '../src/snapshot.ts'

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'snap-'))
  onTestFinished(() => rmSync(d, { recursive: true, force: true }))
  return d
}
function migrationsWith(files: Record<string, string>): string {
  const dir = tmp()
  mkdirSync(join(dir, 'core'))
  for (const [p, sql] of Object.entries(files)) writeFileSync(join(dir, p), sql)
  return dir
}
const V1 = { 'core/0001_init.sql': 'create table core_notes (id integer primary key, body text not null);' }
const V2 = { ...V1, 'core/0002_tags.sql': 'create table core_tags (id integer primary key, note integer not null);' }
const V2_BROKEN = { ...V2, 'core/0003_bad.sql': 'insert into core_notes (id, body) values (99, null);' }
/** A clock that moves one second per reading, so snapshot names never collide. */
function ticking(year = 2026): () => Date {
  let t = 0
  return () => new Date(Date.UTC(year, 11, 1, 0, 0, ++t))
}
const noLog = { log: () => {} }
const v2 = () => ({ dir: migrationsWith(V2) })

/** Every schema statement and every row, in a fixed order: two databases with equal dumps hold the same data. */
function dump(file: string): unknown {
  const db = new Database(file, { readonly: true })
  try {
    const sql = "select type, name, sql from sqlite_master where name not like 'sqlite_%' order by name"
    const schema = db.prepare(sql).all() as Array<{ type: string; name: string }>
    const rows: Record<string, unknown[]> = {}
    for (const { type, name } of schema)
      if (type === 'table') rows[name] = db.prepare(`select * from "${name}" order by rowid`).all()
    return { schema, rows }
  } finally {
    db.close()
  }
}
/** A relay data dir already migrated to V1 with two notes in it. */
function seeded(): string {
  const dir = tmp()
  const db = openDatabase(dir, { migrate: { dir: migrationsWith(V1) }, snapshot: noLog })
  db.prepare("insert into core_notes (id, body) values (1, 'one'), (2, 'two')").run()
  db.close()
  return dir
}

it('a failing migration restores the exact prior database and exits with the error', () => {
  const dir = seeded()
  const before = dump(join(dir, 'relay.sqlite'))
  const migrate = { dir: migrationsWith(V2_BROKEN) }
  const snapshot = noLog
  expect(() => openDatabase(dir, { migrate, snapshot })).toThrow(/NOT NULL/i)
  expect(dump(join(dir, 'relay.sqlite'))).toEqual(before) // 0002 had been applied before 0003 failed: gone again
  expect(existsSync(join(dir, 'relay.sqlite-wal'))).toBe(false)
  expect(listSnapshots(dir)).toEqual([]) // the used snapshot is dropped, older ones are not eroded
  // and the old version opens it again
  const again = openDatabase(dir, { migrate: { dir: migrationsWith(V1) }, snapshot: noLog })
  expect(again.prepare('select body from core_notes order by id').all()).toEqual([{ body: 'one' }, { body: 'two' }])
  again.close()
})
it('a damaged snapshot is refused and the live database is left alone', () => {
  const dir = seeded()
  const db = new Database(join(dir, 'relay.sqlite'))
  const snap = takeSnapshot(db, dir, { version: 'x' })
  db.close()
  const before = readFileSync(join(dir, 'relay.sqlite'))
  const bytes = readFileSync(snap.path)
  bytes.fill(0xff, 4096, 4300) // page 2 gone: the file still opens as a database, only its check can tell
  writeFileSync(snap.path, bytes)
  expect(() => restoreSnapshot(dir, snap.name)).toThrow(/failed its check/)
  expect(readFileSync(join(dir, 'relay.sqlite')).equals(before)).toBe(true)
})
it('three future-dated snapshots (a clock that ran ahead) do not push out the new one', () => {
  const dir = seeded()
  const probe = new Database(join(dir, 'relay.sqlite'))
  const now = ticking(2099)
  for (let i = 0; i < 3; i++) takeSnapshot(probe, dir, { version: `old${i}`, now })
  probe.close()
  openDatabase(dir, { migrate: v2(), snapshot: { version: 'new' } }).close()
  const names = listSnapshots(dir)
  expect(names).toHaveLength(SNAPSHOT_KEEP)
  expect(names.filter((n) => n.endsWith('-before-vnew.sqlite'))).toHaveLength(1)
})
it('restore and migration leave the live file alone while another connection has it open', () => {
  const dir = seeded()
  const db = new Database(join(dir, 'relay.sqlite'))
  const snap = takeSnapshot(db, dir, { version: 'x' })
  db.prepare("insert into core_notes (id, body) values (3, 'three')").run() // sits in the WAL
  const live = join(dir, 'relay.sqlite')
  const before = { main: readFileSync(live), wal: readFileSync(`${live}-wal`) }
  expect(() => openDatabase(dir, { migrate: v2(), snapshot: noLog, migrationWaitMs: 1 })).toThrow(DatabaseBusyError)
  expect(() => restoreSnapshot(dir, snap.name)).toThrow(DatabaseBusyError)
  expect(readFileSync(live).equals(before.main)).toBe(true)
  expect(readFileSync(`${live}-wal`).equals(before.wal)).toBe(true)
  expect(db.prepare('select count(*) as n from core_notes').get()).toEqual({ n: 3 }) // and its owner is undisturbed
  db.close()
  restoreSnapshot(dir, snap.name) // nobody has it open now: it goes through
  const r = new Database(live, { readonly: true })
  expect(r.prepare('select count(*) as n from core_notes').get()).toEqual({ n: 2 })
  r.close()
})
const spaceNeeded = (dir: string) => Math.ceil(statSync(join(dir, 'relay.sqlite')).size * 1.2) + 16 * 1024 * 1024
it('refuses to migrate when the volume is short of space, and changes nothing', () => {
  const dir = seeded()
  const before = dump(join(dir, 'relay.sqlite'))
  const snapshot = { freeBytes: () => 1024, ...noLog }
  expect(() => openDatabase(dir, { migrate: v2(), snapshot })).toThrow(SnapshotSpaceError)
  expect(dump(join(dir, 'relay.sqlite'))).toEqual(before)
  expect(listSnapshots(dir)).toEqual([])
})
it('the copy from before an update stays when its starts were killed in different migrations (#2399)', () => {
  const dir = seeded()
  const now = ticking()
  const live = new Database(join(dir, 'relay.sqlite'))
  const take = (version: string) => takeSnapshot(live, dir, { version, now }).name
  const commit = (name: string) =>
    live.prepare("insert into _migrations (module, name, applied_at) values ('core', ?, 1)").run(name)
  const earlier = take('w')
  const wayBack = take('x')
  commit('0001_first')
  const half = take('x')
  commit('0001_second')
  live.close()
  const spare = statSync(join(dir, 'snapshots', earlier)).size
  const need = spaceNeeded(dir)
  const update = (short: number) => {
    const freeBytes = () => need - short + (existsSync(join(dir, 'snapshots', earlier)) ? 0 : spare)
    openDatabase(dir, { migrate: v2(), snapshot: { version: 'x', now, freeBytes } }).close()
  }
  expect(() => update(spare + 1)).toThrow(SnapshotSpaceError)
  expect(listSnapshots(dir)).toEqual([earlier, wayBack, half])
  update(spare)
  expect(listSnapshots(dir)).toEqual([wayBack, half, expect.stringMatching(/-before-vx\.sqlite$/)])
})

it('a snapshot includes committed WAL notes and excludes another writer’s unfinished edit', () => {
  const dir = seeded()
  const file = join(dir, 'relay.sqlite')
  const writer = new Database(file)
  const reader = new Database(file)
  try {
    writer.exec(
      "update core_notes set body = 'saved' where id = 1; begin immediate; update core_notes set body = 'draft' where id = 1",
    )
    const snap = takeSnapshot(reader, dir, { version: 'x' })
    expect(dump(snap.path)).toMatchObject({
      rows: {
        core_notes: [
          { id: 1, body: 'saved' },
          { id: 2, body: 'two' },
        ],
      },
    })
  } finally {
    writer.close()
    reader.close()
  }
})
