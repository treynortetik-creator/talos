// The memory index is built in batches: many notes per commit, not one commit per note. Each commit of the bridge's SQLite files
// waits for a full sync to the disk (src/sqlite-sync.ts), so a build of thousands of notes one commit at a time would wait for
// thousands of syncs. A note's row and its text still go in the same commit, and a build that fails midway keeps the batches
// it finished and none of the one it was in.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { memoryIndexPath } from '../src/memory/config.ts'
import { MemoryBrowser } from '../src/memory/service.ts'
import { tempHome } from './helpers.ts'

function homeWithNotes(n: number): string {
  const home = tempHome()
  const agent = join(home, 'agent')
  for (let i = 0; i < n; i++) {
    const d = join(agent, 'notes', `d${i % 7}`)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, `n${i}.md`), `# Note ${i}\nzzbatchword ${i}\n`)
  }
  writeFileSync(
    join(home, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      agent_dir: agent,
      max_file_kb: 512,
      roots: [{ id: 'notes', label: 'Notes', path: 'notes', include: ['**/*'], exclude: [] }],
    }),
    { mode: 0o600 },
  )
  return home
}

test('polling recovers a notes folder missing at startup', async () => {
  const home = homeWithNotes(1)
  const folder = join(home, 'agent/notes')
  const away = `${folder}-away`
  renameSync(folder, away)
  const clock = fakeClock()
  const svc = new MemoryBrowser({ home, clock, log: nullLogger, switchOn: () => true, watch: false })
  try {
    expect(svc.available).toBe(true)
    expect(svc.enabled()).toBe(false)
    renameSync(away, folder)
    clock.advance(5 * 60_000)
    await svc.idle()
    expect(svc.enabled()).toBe(true)
    expect(svc.count()).toBe(1)
    expect(committed(home)).toEqual({ files: 1, fts: 1, orphans: 0 })
  } finally {
    svc.stop()
  }
})

/** What another connection sees committed: rows in idx_files, rows in mem_fts, and rows of either without the other. */
function committed(home: string) {
  const db = new Database(memoryIndexPath(home), { readonly: true })
  try {
    const n = (sql: string) => (db.query(sql).get() as { n: number }).n
    return {
      files: n('SELECT count(*) AS n FROM idx_files'),
      fts: n('SELECT count(*) AS n FROM mem_fts'),
      orphans:
        n('SELECT count(*) AS n FROM idx_files WHERE id NOT IN (SELECT rowid FROM mem_fts)') +
        n('SELECT count(*) AS n FROM mem_fts WHERE rowid NOT IN (SELECT id FROM idx_files)'),
    }
  } catch {
    return { files: 0, fts: 0, orphans: 0 } // the tables are not even visible yet
  } finally {
    db.close()
  }
}

test('raising max_file_kb makes the rest of an unchanged note searchable', async () => {
  const { readFileSync } = await import('node:fs')
  const home = homeWithNotes(1)
  const config = join(home, 'memory.json')
  const cfg = JSON.parse(readFileSync(config, 'utf8'))
  writeFileSync(join(home, 'agent/notes/d0/n0.md'), 'a'.repeat(1100) + ' brassband')
  const open = () =>
    new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  writeFileSync(config, JSON.stringify({ ...cfg, max_file_kb: 1 }))
  const first = open()
  try {
    await first.idle()
  } finally {
    first.stop()
  }
  writeFileSync(config, JSON.stringify({ ...cfg, max_file_kb: 2 }))
  const second = open()
  try {
    await second.idle()
    const query = { q: 'brassband', limit: 20, root_ids: [], cursor: null } as never
    expect((await second.search(query)).hits.map((h) => h.path)).toEqual(['d0/n0.md'])
  } finally {
    second.stop()
  }
})

test('a failed indexing transaction does not report a ready search index', async () => {
  const home = homeWithNotes(2)
  const open = () =>
    new MemoryBrowser({
      home,
      clock: fakeClock(),
      log: nullLogger,
      watch: false,
      switchOn: () => true,
    })
  const first = open()
  try {
    await first.idle()
  } finally {
    first.stop()
  }
  const db = new Database(memoryIndexPath(home))
  db.exec(
    "CREATE TRIGGER fail_insert BEFORE INSERT ON idx_files BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END",
  )
  db.close()
  writeFileSync(join(home, 'agent/notes/d0/n0.md'), 'freshword')
  const svc = open()
  try {
    await svc.idle()
    const result = await svc.search({ q: 'freshword', limit: 20, root_ids: [], cursor: null } as never)
    expect(result.hits).toEqual([])
    expect(result.index).toBe('dirty')
  } finally {
    svc.stop()
  }
})

test('repointing a root indexes the replacement folder with matching file metadata', async () => {
  const { utimesSync } = await import('node:fs')
  const { cmdMemory } = await import('../src/memory/cli.ts')
  const home = homeWithNotes(1)
  const agent = join(home, 'agent')
  mkdirSync(join(agent, 'replacement/d0'), { recursive: true })
  for (const [folder, word] of [
    ['notes', 'firstword'],
    ['replacement', 'otherword'],
  ]) {
    const file = join(agent, folder, 'd0/n0.md')
    writeFileSync(file, word)
    utimesSync(file, 1700000000, 1700000000)
  }
  const open = () =>
    new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  const first = open()
  try {
    await first.idle()
  } finally {
    first.stop()
  }
  expect(await cmdMemory({ home } as never, ['set-root', 'Notes', 'replacement'], { out() {}, err() {} })).toBe(0)
  const current = open()
  try {
    await current.idle()
    const note = await current.read({ root_id: 'notes', path: 'd0/n0.md', offset: 0 } as never)
    expect(note.text).toBe('otherword')
    const hits = async (q: string) =>
      (await current.search({ q, root_ids: [], limit: 10, cursor: null } as never)).hits.length
    expect([await hits('firstword'), await hits('otherword')]).toEqual([0, 1])
  } finally {
    current.stop()
  }
})

function truncatedNote(first: string) {
  const home = homeWithNotes(1)
  const config = join(home, 'memory.json')
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), max_file_kb: 1 }))
  const file = join(home, 'agent/notes/d0/n0.md')
  const prefix = 'a'.repeat(1024)
  writeFileSync(file, prefix + first)
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  return { svc, file, prefix }
}

test('attaching a truncated note detects edits beyond its preview', async () => {
  const { svc, file, prefix } = truncatedNote('first ending')
  try {
    await svc.idle()
    const req = { root_id: 'notes', path: 'd0/n0.md' }
    const note = await svc.read({ ...req, offset: 0 } as never)
    expect(note.text).toBe(prefix)
    writeFileSync(file, `${prefix}new ending`)
    const result = svc.checkRefs([{ kind: 'memory', ...req, sha256: note.sha256 }])
    expect(result.meta.memory_path).toBe(realpathSync(file))
    expect(result.meta.memory_changed).toBe('true')
  } finally {
    svc.stop()
  }
})
