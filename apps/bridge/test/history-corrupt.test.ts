import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import type { MessageT } from '@talos-app/protocol'
import { loadExampleConfig, t } from '@talos-app/testkit'
import { Bridge } from '../src/bridge.ts'
import { loadEnv } from '../src/config.ts'
import { openHistoryOrKeepAside } from '../src/history-recover.ts'
import { openHistory } from '../src/history-store.ts'
import { nullLogger } from '../src/log.ts'
import { tempHome } from './helpers.ts'
import { durableSqlite } from './sqlite-durable.ts'

durableSqlite()

/** The kept database files (their -wal and -shm companions are checked by name where they matter). */
const quarantined = (home: string) =>
  readdirSync(home).filter((f) => f.startsWith('history.sqlite.corrupt-') && !/-(wal|shm)$/.test(f))

test('damage preserves the history and its side files and leaves a working replacement', () => {
  const home = tempHome('talos-hist-')
  const path = join(home, 'history.sqlite')
  const bad = Buffer.from('not a database. '.repeat(400))
  writeFileSync(path, bad)
  writeFileSync(`${path}-wal`, Buffer.from('stale wal bytes '.repeat(300)))
  writeFileSync(`${path}-shm`, Buffer.alloc(32768))
  const { store, keptAs } = openHistoryOrKeepAside(path, nullLogger, NOW)
  try {
    expect(keptAs).toBeDefined()
    const kept = join(home, keptAs as string)
    expect(readFileSync(kept)).toEqual(bad)
    expect(existsSync(`${kept}-shm`)).toBe(true)
    expect(existsSync(`${kept}-wal`)).toBe(true)
    expect(store.kvGet('history_kept_aside')).toBe(keptAs)
    store.addMessage(message(1))
    expect(store.getMessage(message(1).id)?.text).toBe(message(1).text)
  } finally {
    store.close()
  }
})

const NOW = Date.now()
const message = (i: number): MessageT => ({
  id: `m_hist${String(i).padStart(6, '0')}`,
  thread_id: 'general',
  author: i % 2 ? 'agent' : 'owner',
  kind: 'text',
  text: `history message ${i} about the quarterly plan`,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date(NOW - (3000 - i) * 1000).toISOString(),
})

let healthyBytes: Buffer | undefined
function buildHealthy(path: string) {
  if (!healthyBytes) {
    const tmp = join(tempHome('talos-hist-healthy-'), 'history.sqlite')
    buildHealthyOnce(tmp)
    healthyBytes = readFileSync(tmp)
  }
  writeFileSync(path, healthyBytes)
}
function buildHealthyOnce(path: string) {
  const s = openHistory(path)
  s.db.exec('BEGIN')
  for (let i = 0; i < 2000; i++) s.addMessage(message(i))
  s.db.exec('COMMIT')

  s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  s.close()
}

const PAGE = 4096
/** What `quick_check` does on this file: its rows, or the SQLite code it threw. */
function checkOutcome(path: string): { rows?: string[]; code?: string } {
  const db = new Database(path)
  try {
    return { rows: (db.query('PRAGMA quick_check').all() as Array<{ quick_check: string }>).map((r) => r.quick_check) }
  } catch (e) {
    return { code: (e as { code?: string }).code ?? 'unknown' }
  } finally {
    db.close()
  }
}

/** What `quick_check` and then FTS5's own `integrity-check` of the search index do on this file (the check is rolled back). */
function indexCheckOutcome(path: string): { rows?: string[]; code?: string; fts?: string } {
  const outcome: { rows?: string[]; code?: string; fts?: string } = checkOutcome(path)
  const db = new Database(path)
  try {
    db.exec('BEGIN')
    db.run("INSERT INTO msg_fts_v2(msg_fts_v2) VALUES('integrity-check')")
    outcome.fts = 'ok'
  } catch (e) {
    outcome.fts = (e as { code?: string }).code ?? 'unknown'
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK')
    db.close()
  }
  return outcome
}

/**
 * Garbles 40 bytes inside one block of the search index until the check answers the way `accept` wants, and returns that
 * answer. The damage is by structure, not by file offset: each block of FTS5's own data table (`msg_fts_v2_data`, the segment
 * blocks, ids above the averages (1) and structure (10) records) is read through SQL, its bytes are found in the file by
 * content, and only those payload bytes are overwritten, so every page header and cell stays well formed and the damage is
 * in the search index alone. (Writing at fixed page offsets assumed one SQLite's page layout: on a newer one, Bun's bundled
 * 3.51+ on Linux or 3.54 here, the bytes landed in the b-tree. SQL cannot write the block itself: Bun opens databases in
 * defensive mode, where FTS5's shadow tables "may not be modified".) Each try is put back unless it is the damage wanted.
 */
function garbleSearchIndex<O extends { rows?: string[]; code?: string }>(
  path: string,
  accept: (o: O) => boolean,
  check: (path: string) => O = checkOutcome as (path: string) => O,
  offsets: number[] = [200, 2000],
): O {
  const blocks = (() => {
    const db = new Database(path)
    try {
      return (
        db.query('SELECT block AS b FROM msg_fts_v2_data WHERE id > 10 ORDER BY id').all() as Array<{ b: Uint8Array }>
      ).map((r) => Buffer.from(r.b))
    } finally {
      db.close()
    }
  })()
  const file = readFileSync(path)
  const fd = openSync(path, 'r+')
  try {
    for (const block of blocks)
      for (const want of offsets) {
        if (block.length < 128) continue
        const at = Math.min(want, block.length - 64)
        // 64 bytes of the block, found once in the file: where its payload lies, whatever page it is on
        const needle = block.subarray(at, at + 64)
        const pos = file.indexOf(needle)
        if (pos < 0 || file.indexOf(needle, pos + 1) >= 0) continue
        const was = Buffer.alloc(40)
        readSync(fd, was, 0, 40, pos)
        writeSync(fd, Buffer.alloc(40, 0xff), 0, 40, pos)
        const outcome = check(path)
        if (accept(outcome)) return outcome
        writeSync(fd, was, 0, 40, pos)
      }
  } finally {
    closeSync(fd)
  }
  throw new Error('no search block could be damaged in that way')
}
/**
 * quick_check's answer when the damage is in the search index and nowhere else: every line names the FTS5 index msg_fts_v2. SQLite
 * words it differently by version (3.44-3.50: "malformed inverted index for FTS5 table main.msg_fts_v2"; newer, e.g. 3.54:
 * 'fts5: corruption found reading blob N from table "msg_fts_v2"'), so the lines are matched by what they name, not their words.
 * The bridge itself never reads these lines (history-recover.ts drops the search tables and checks again).
 */
const ftsOnly = (rows: readonly string[] | undefined): boolean =>
  Array.isArray(rows) &&
  rows.length > 0 &&
  rows.every((r) => /\bmsg_fts_v2\b/.test(r) && /fts5/i.test(r) && !/\bmessages\b/.test(r))
describe('what is moved and what is not', () => {
  test(
    'damage to the search index queues a rebuild and preserves every message',
    () => {
      const home = tempHome('talos-hist-')
      const path = join(home, 'history.sqlite')
      buildHealthy(path)
      const before = new Database(path)
      const messagesBefore = before.query('SELECT * FROM messages ORDER BY rowid').all()
      before.close()
      garbleSearchIndex(
        path,
        // the file is sound apart from the search index (a newer quick_check names it, an older one says ok), and the index check fails
        (o) => (JSON.stringify(o.rows) === '["ok"]' || ftsOnly(o.rows)) && o.fts === 'SQLITE_CORRUPT_VTAB',
        indexCheckOutcome,
        [200, 2000, PAGE - 600, PAGE - 200],
      )
      const garbled = new Database(path)
      expect(garbled.query('SELECT * FROM messages ORDER BY rowid').all()).toEqual(messagesBefore) // the damage is search only
      garbled.close()
      // the start's own check repairs it (not a later weekly rebuild): it says so, and leaves the rebuild queued
      const opened = openHistoryOrKeepAside(path, nullLogger, NOW)
      expect(opened.keptAs).toBeUndefined()
      expect(opened.store.db.query('SELECT * FROM messages ORDER BY rowid').all()).toEqual(messagesBefore)
      expect(opened.store.kvGet('search_dirty_v2')).toBe('1')
      opened.store.close()
    },
    t(35_000),
  )

  const fresh = () => {
    const home = tempHome('talos-hist-')
    const path = join(home, 'history.sqlite')
    buildHealthy(path)
    return { home, path, before: readFileSync(path) }
  }
  const noWait = () => {}

  test('a healthy file under a real lock (busy) is not damage: nothing is moved and the start is refused', () => {
    const home = tempHome('talos-hist-')
    const path = join(home, 'history.sqlite')
    buildHealthy(path)
    const before = readFileSync(path)
    const holder = new Database(path)
    holder.exec('PRAGMA locking_mode = EXCLUSIVE')
    holder.exec('BEGIN EXCLUSIVE') // another process holding the file: every other connection gets "database is locked"
    try {
      expect(() => openHistoryOrKeepAside(path, nullLogger, NOW, { sleep: noWait })).toThrow(/locked|busy/i)
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    expect(quarantined(home)).toHaveLength(0)
    expect(readFileSync(path).equals(before)).toBe(true)
  })

  test('a thread session leaves damaged history for the live bridge', async () => {
    const home = tempHome('talos-hist-')
    const bad = Buffer.from('not a database. '.repeat(400))
    const file = join(home, 'history.sqlite')
    writeFileSync(file, bad)
    writeFileSync(join(home, 'config.json'), JSON.stringify(loadExampleConfig('default')))
    const env = loadEnv({ TALOS_APP_HOME: home, TALOS_APP_BRIDGE: '0', TALOS_APP_WORKER_THREAD: 'general' })
    await expect(Bridge.create({ env, keyless: true, logger: nullLogger })).rejects.toThrow(/not a database/)
    expect(readFileSync(file)).toEqual(bad)
  })
  test('a file that checked out is not moved when the open after the check fails (an update that cannot read it)', () => {
    const f = fresh()
    const openExisting = () => {
      throw new Error('migration failed')
    }
    const hooks = { sleep: noWait, openExisting }
    expect(() => openHistoryOrKeepAside(f.path, nullLogger, NOW, hooks)).toThrow()
    expect(quarantined(f.home)).toHaveLength(0)
    expect(readFileSync(f.path).equals(f.before)).toBe(true)
  })

  test('a read error in the -wal (the newest messages) refuses the start and moves nothing', () => {
    const f = fresh()
    writeFileSync(`${f.path}-wal`, Buffer.alloc(12_345, 1)) // a size of its own
    const readAt = ((fd: number, buf: Buffer, off: number, len: number, pos: number) => {
      if (fstatSync(fd).size === 12_345) throw Object.assign(new Error('EIO'), { code: 'EIO' })
      return readSync(fd, buf, off, len, pos)
    }) as typeof readSync
    expect(() => openHistoryOrKeepAside(f.path, nullLogger, NOW, { readAt })).toThrow(/EIO/)
    expect(quarantined(f.home)).toHaveLength(0)
  })

  test('a full disk while the new history is made puts the damaged file back, so the next start tries again and tells the owner', () => {
    const home = tempHome('talos-hist-')
    const path = join(home, 'history.sqlite')
    const bad = Buffer.from('not a database. '.repeat(400))
    writeFileSync(path, bad)
    expect(() =>
      openHistoryOrKeepAside(path, nullLogger, NOW, {
        openFresh: () => {
          throw new Error('ENOSPC: no space left on device')
        },
      }),
    ).toThrow(/no space left/)
    expect(quarantined(home)).toHaveLength(0)
    expect(readFileSync(path).equals(bad)).toBe(true)
    const again = openHistoryOrKeepAside(path, nullLogger, NOW)
    expect(again.keptAs).toBeDefined()
    expect(again.store.kvGet('history_kept_aside')).toBe(again.keptAs as string)
    again.store.close()
  })
})
