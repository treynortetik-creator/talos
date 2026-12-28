import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { openDatabase, rollbackFailedStart } from '../src/core/db.ts'
import {
  DatabaseBusyError,
  listSnapshots,
  pruneSnapshots,
  restoreSnapshot,
  SNAPSHOT_KEEP,
  SnapshotSpaceError,
  snapshotCommand,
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

describe('snapshot before migrating', () => {
  it('writes a snapshot of the old state, named with the version, before a pending migration runs', () => {
    const dir = seeded()
    const lines: string[] = []
    const capture = (_: string, msg: string) => lines.push(msg)
    const db = openDatabase(dir, { migrate: v2(), snapshot: { version: '1.2.3', log: capture } })
    expect(db.prepare('select count(*) as n from core_tags').get()).toEqual({ n: 0 }) // the migration ran
    db.close()
    const names = listSnapshots(dir)
    expect(names).toHaveLength(1)
    expect(names[0]).toMatch(/^relay-\d{8}T\d{9}Z-before-v1\.2\.3\.sqlite$/)
    const snap = dump(join(dir, 'snapshots', names[0] as string)) as { rows: Record<string, unknown[]> }
    expect(Object.keys(snap.rows).sort()).toEqual(['_migrations', 'core_notes']) // the state before 0002
    expect(snap.rows.core_notes).toHaveLength(2)
    expect(lines).toEqual(['database snapshot written before migrating'])
  })
  it('keeps only the newest N, oldest dropped', () => {
    const dir = seeded()
    const db = new Database(join(dir, 'relay.sqlite'))
    const now = ticking()
    for (let i = 0; i < 5; i++) pruneSnapshots(dir, 3, takeSnapshot(db, dir, { version: `v${i}`, now }).name)
    db.close()
    const names = listSnapshots(dir)
    expect(names).toHaveLength(3)
    expect(names.map((n) => n.match(/-before-v(v\d)\./)?.[1])).toEqual(['v2', 'v3', 'v4'])
    expect(readdirSync(join(dir, 'snapshots')).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
  it('is consistent while another connection keeps writing', async () => {
    const dir = seeded()
    const file = join(dir, 'relay.sqlite')
    new Database(file)
      .exec(
        'create table acct (id integer primary key, v integer not null); insert into acct values (1, 1000), (2, 0), (3, 0)',
      )
      .close()
    const worker = new Worker(new URL('./helpers/snapshot-writer.mjs', import.meta.url), { workerData: { file } })
    const done = new Promise<number>((res, rej) => {
      worker.on('message', (m: { done?: number }) => m.done !== undefined && res(m.done))
      worker.on('error', rej)
    })
    await new Promise<void>((res, rej) => {
      worker.on('message', (m: { ready?: number }) => m.ready && res())
      worker.on('error', rej)
    })
    const db = new Database(file)
    db.pragma('busy_timeout = 5000')
    const now = ticking()
    const seen: number[] = []
    for (let i = 0; i < 5; i++) {
      const snap = takeSnapshot(db, dir, { version: 'w', keep: 10, now })
      const s = new Database(snap.path, { readonly: true })
      const [a, b, n] = s.prepare('select v from acct order by id').pluck().all() as [number, number, number]
      expect(s.pragma('integrity_check', { simple: true })).toBe('ok')
      s.close()
      expect(a + b).toBe(1000) // never a torn commit
      expect(n).toBe(1000 - a)
      expect(n).toBeGreaterThanOrEqual(100) // and it has what was committed before it began, WAL included
      seen.push(n)
    }
    worker.postMessage('stop')
    expect(await done).toBeGreaterThanOrEqual(100)
    db.close()
    expect(seen).toHaveLength(5)
  })
})

describe('rollback', () => {
  it('a failing migration restores the exact prior database and exits with the error', () => {
    const dir = seeded()
    const before = dump(join(dir, 'relay.sqlite'))
    const lines: string[] = []
    const snapshot = { version: '9.9.9', log: (_: string, msg: string) => lines.push(msg) }
    const migrate = { dir: migrationsWith(V2_BROKEN) }
    expect(() => openDatabase(dir, { migrate, snapshot })).toThrow(/NOT NULL/i)
    expect(dump(join(dir, 'relay.sqlite'))).toEqual(before) // 0002 had been applied before 0003 failed: gone again
    expect(existsSync(join(dir, 'relay.sqlite-wal'))).toBe(false)
    expect(lines).toContain('migration failed; database restored from its snapshot, exiting')
    expect(listSnapshots(dir)).toEqual([]) // the used snapshot is dropped, older ones are not eroded
    // and the old version opens it again
    const again = openDatabase(dir, { migrate: { dir: migrationsWith(V1) }, snapshot: noLog })
    expect(again.prepare('select body from core_notes order by id').all()).toEqual([{ body: 'one' }, { body: 'two' }])
    again.close()
  })
  it('a failed start-up check after migrating restores it too', () => {
    const dir = seeded()
    const before = dump(join(dir, 'relay.sqlite'))
    rollbackFailedStart(openDatabase(dir, { migrate: v2() }), 'start-up failed')
    expect(dump(join(dir, 'relay.sqlite'))).toEqual(before)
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
})

describe('R1-2: rotation never deletes the snapshot just written', () => {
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
})

describe('R1-3 / R1-4: the exclusive lock', () => {
  it('a restore is refused while another connection has the database open, and the live file is untouched', () => {
    const dir = seeded()
    const db = new Database(join(dir, 'relay.sqlite'))
    const snap = takeSnapshot(db, dir, { version: 'x' })
    db.prepare("insert into core_notes (id, body) values (3, 'three')").run() // sits in the WAL
    const live = join(dir, 'relay.sqlite')
    const before = { main: readFileSync(live), wal: readFileSync(`${live}-wal`) }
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
  it('a boot with migrations pending refuses to migrate while an old deploy has the database open', () => {
    const dir = seeded()
    const old = new Database(join(dir, 'relay.sqlite'))
    old.pragma('journal_mode = WAL')
    old.prepare('select count(*) from core_notes').get() // the old relay's connection, idle
    const before = dump(join(dir, 'relay.sqlite'))
    const lines: string[] = []
    const snapshot = { log: (_: string, msg: string) => lines.push(msg) }
    expect(() => openDatabase(dir, { migrate: v2(), snapshot, migrationWaitMs: 1 })).toThrow(DatabaseBusyError)
    expect(lines).toContain('another process has the database open; not migrating')
    expect(listSnapshots(dir)).toEqual([])
    old.prepare("insert into core_notes (id, body) values (3, 'still serving')").run() // the old deploy keeps working
    old.close()
    const after = dump(join(dir, 'relay.sqlite')) as { schema: Array<{ name: string }> }
    expect(after.schema.some((r) => r.name === 'core_tags')).toBe(false)
    expect(JSON.stringify(before)).toContain('"one"')
  })
})

describe('R1-6: space', () => {
  const spaceNeeded = (dir: string) => Math.ceil(statSync(join(dir, 'relay.sqlite')).size * 1.2) + 16 * 1024 * 1024
  it('refuses to migrate when the volume is short of space, and changes nothing', () => {
    const dir = seeded()
    const before = dump(join(dir, 'relay.sqlite'))
    const lines: string[] = []
    const snapshot = { freeBytes: () => 1024, log: (_: string, m: string) => lines.push(m) }
    expect(() => openDatabase(dir, { migrate: v2(), snapshot })).toThrow(SnapshotSpaceError)
    expect(lines).toContain('not enough free disk space for a snapshot; not migrating')
    expect(dump(join(dir, 'relay.sqlite'))).toEqual(before)
    expect(listSnapshots(dir)).toEqual([])
  })

  it('older copies make room before the newest matching copy and preserve the one before a partial update', () => {
    const dir = seeded()
    const now = ticking()
    const live = new Database(join(dir, 'relay.sqlite'))
    const take = () => takeSnapshot(live, dir, { version: 'x', now }).name
    const [old, wayBack] = [take(), take()]
    live.exec("insert into _migrations (module, name, applied_at) values ('core', '0001_half', 1)")
    const [half, newest] = [take(), take()]
    live.close()
    const empty = 'relay-20261231T000000000Z-before-vx.sqlite' // damaged: must not count as the newest
    writeFileSync(join(dir, 'snapshots', empty), '')
    const update = (freeBytes: () => number) => openDatabase(dir, { migrate: v2(), snapshot: { now, freeBytes } })
    expect(() => update(() => 1024)).toThrow(SnapshotSpaceError)
    expect(listSnapshots(dir)).toEqual([old, wayBack, half, newest, empty]) // no use, so nothing went
    // Room for the next one only once both spare ones are gone.
    const gone = () => [old, half].filter((n) => !existsSync(join(dir, 'snapshots', n))).length
    const seen = new Set<string>()
    update(() => {
      seen.add(listSnapshots(dir).join())
      return spaceNeeded(dir) - 2 + gone()
    }).close()
    expect([...seen].slice(0, 3)).toEqual([
      [old, wayBack, half, newest, empty].join(),
      [wayBack, half, newest, empty].join(),
      [wayBack, newest, empty].join(),
    ])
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
})

describe('by-hand rollback command', () => {
  it('lists snapshots and restores the newest, or a named one', () => {
    const dir = seeded()
    const db = openDatabase(dir, { migrate: v2() })
    db.prepare("insert into core_notes (id, body) values (3, 'three')").run()
    db.close()
    const out: string[] = []
    expect(snapshotCommand(['snapshots'], dir, (l) => out.push(l))).toBe(0)
    expect(out.map((l) => l.split(' ')[0])).toEqual(listSnapshots(dir))
    expect(snapshotCommand(['restore-snapshot'], dir, (l) => out.push(l))).toBe(0)
    const r = new Database(join(dir, 'relay.sqlite'), { readonly: true })
    expect(r.prepare('select count(*) as n from core_notes').get()).toEqual({ n: 2 })
    r.close()
    expect(snapshotCommand(['restore-snapshot', 'nope.sqlite'], dir, (l) => out.push(l))).toBe(1)
  })
})
