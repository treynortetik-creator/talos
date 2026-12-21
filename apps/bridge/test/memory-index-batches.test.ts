// The memory index is built in batches: many notes per commit, not one commit per note. Each commit of the bridge's SQLite files
// waits for a full sync to the disk (src/sqlite-sync.ts), so a build of thousands of notes one commit at a time would wait for
// thousands of syncs. A note's row and its text still go in the same commit, and a build that fails midway keeps the batches
// it finished and none of the one it was in.
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { nullLogger } from '../src/log.ts'
import { memoryIndexPath } from '../src/memory/config.ts'
import { MEMORY_INDEX_BATCH, MemoryBrowser } from '../src/memory/service.ts'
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

describe('memory index builds commit in batches', () => {
  test('mid-batch, another connection sees none of the batch; at the end it sees every note, each with its text', async () => {
    const total = MEMORY_INDEX_BATCH * 2 + 17
    const home = homeWithNotes(total)
    const seen: Array<{ n: number; files: number }> = []
    const svc = new MemoryBrowser({
      home,
      clock: fakeClock(),
      log: nullLogger,
      switchOn: () => true,
      watch: false,
      afterNoteIndexed: (n) => {
        if (n === 50 || n === MEMORY_INDEX_BATCH + 50) seen.push({ n, files: committed(home).files })
      },
    })
    try {
      await svc.idle()
      // one commit per note would show 49 or 50 here; a batch shows what the previous batches committed and nothing more
      expect(seen).toEqual([
        { n: 50, files: 0 },
        { n: MEMORY_INDEX_BATCH + 50, files: MEMORY_INDEX_BATCH },
      ])
      expect(committed(home)).toEqual({ files: total, fts: total, orphans: 0 })
    } finally {
      svc.stop()
    }
  })

  test('a build that fails midway keeps the finished batches whole and none of the failing one', async () => {
    const home = homeWithNotes(MEMORY_INDEX_BATCH * 2)
    const svc = new MemoryBrowser({
      home,
      clock: fakeClock(),
      log: nullLogger,
      switchOn: () => true,
      watch: false,
      afterNoteIndexed: (n) => {
        if (n === MEMORY_INDEX_BATCH + 10) throw new Error('disk full (test)')
      },
    })
    try {
      await svc.idle()
      expect(committed(home)).toEqual({ files: MEMORY_INDEX_BATCH, fts: MEMORY_INDEX_BATCH, orphans: 0 })
      // and the connection is usable afterwards: no transaction left open
      const db = (svc as unknown as { db: Database }).db
      expect(db.inTransaction).toBe(false)
    } finally {
      svc.stop()
    }
  })
})

test('a blank frontmatter title falls back to the note heading in search', async () => {
  const home = homeWithNotes(1)
  writeFileSync(join(home, 'agent/notes/d0/n0.md'), '---\ntitle:\ntags: [work]\n---\n# Weekly plan\nfindme')
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  try {
    await svc.idle()
    const result = await svc.search({ q: 'findme', limit: 20, root_ids: [], cursor: null } as never)
    expect(result.hits.map((h) => h.title)).toEqual(['Weekly plan'])
  } finally {
    svc.stop()
  }
})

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

test('passing the total text cap removes obsolete hits for later edited notes', async () => {
  const home = homeWithNotes(3)
  const open = () =>
    new MemoryBrowser({
      home,
      clock: fakeClock(),
      log: nullLogger,
      watch: false,
      switchOn: () => true,
      maxTextBytes: 256,
    })
  const old = open()
  const query = { q: 'zzbatchword', limit: 20, root_ids: [], cursor: null } as never
  try {
    await old.idle()
    expect((await old.search(query)).hits).toHaveLength(3)
  } finally {
    old.stop()
  }
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(home, 'agent/notes/d' + i + '/n' + i + '.md'), i === 0 ? 'a'.repeat(256) : 'new')
  }
  const current = open()
  try {
    await current.idle()
    expect((await current.search(query)).hits.map((h) => h.path)).toEqual([])
  } finally {
    current.stop()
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

test('deleting changed notes past the text cap commits in batches and yields between them', async () => {
  const total = MEMORY_INDEX_BATCH * 3 + 5
  const home = homeWithNotes(total)
  const open = (maxTextBytes?: number) =>
    new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true, maxTextBytes })
  const first = open()
  try {
    await first.idle()
  } finally {
    first.stop()
  }
  expect(committed(home).files).toBe(total)
  // every note changes size, and the cap leaves no room: each old row has to go
  for (let i = 0; i < total; i++) writeFileSync(join(home, `agent/notes/d${i % 7}/n${i}.md`), `changed ${i} longer`)
  const svc = open(0)
  const seen = new Set<number>()
  let done = false
  const watcher = (async () => {
    while (!done) {
      seen.add(committed(home).files)
      await new Promise((r) => setImmediate(r))
    }
  })()
  try {
    await svc.idle()
  } finally {
    done = true
    await watcher
    svc.stop()
  }
  expect(committed(home)).toEqual({ files: 0, fts: 0, orphans: 0 })
  // one transaction for all of them would show only the start and the end
  expect(seen.size).toBeGreaterThan(2)
})

test('a v4 index still takes the older five-column upsert, and a reindex keeps its rows', async () => {
  const home = homeWithNotes(3)
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  try {
    await svc.idle()
  } finally {
    svc.stop()
  }
  const db = new Database(memoryIndexPath(home))
  try {
    db.exec("INSERT INTO idx_files (root, path, size, mtime_ms, title) VALUES ('notes', 'old.md', 1, 1, 'Old')")
    expect(db.query("SELECT prefix_bytes AS p FROM idx_files WHERE path = 'old.md'").get()).toEqual({ p: -1 })
  } finally {
    db.close()
  }
  const again = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  try {
    await again.idle()
    await again.reindex()
    expect(committed(home)).toEqual({ files: 3, fts: 3, orphans: 0 })
  } finally {
    again.stop()
  }
})

test('search uses the heading after empty frontmatter', async () => {
  const home = homeWithNotes(1)
  writeFileSync(join(home, 'agent/notes/d0/n0.md'), '---\n---\n# Orchard\n\n---\nneedle\n')
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, switchOn: () => true, watch: false })
  try {
    await svc.idle()
    const page = await svc.search({ q: 'needle', root_ids: [], limit: 10, cursor: null } as never)
    expect(page.hits.map((h) => h.title)).toEqual(['Orchard'])
  } finally {
    svc.stop()
  }
})

test('a wiki link falls back when the closest namesake was deleted', async () => {
  const { unlinkSync } = await import('node:fs')
  const home = homeWithNotes(1)
  const notes = join(home, 'agent/notes')
  writeFileSync(join(notes, 'd0/n0.md'), '[[plan]]')
  writeFileSync(join(notes, 'd0/plan.md'), '# Nearby')
  writeFileSync(join(notes, 'plan.md'), '# Other')
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, switchOn: () => true, watch: false })
  const request = { root_id: 'notes', path: 'd0/n0.md', offset: 0 } as never
  try {
    await svc.idle()
    expect((await svc.read(request)).links?.[0]?.path).toBe('d0/plan.md')
    unlinkSync(join(notes, 'd0/plan.md'))
    expect((await svc.read(request)).links?.[0]?.path).toBe('plan.md')
  } finally {
    svc.stop()
  }
})

test('a listing with an unaddressable sibling can still be decoded', async () => {
  const { MemoryEntry } = await import('@talos-app/protocol')
  const home = homeWithNotes(1)
  writeFileSync(join(home, 'agent/notes/d0/two\nlines.md'), '# Two lines')
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, switchOn: () => true, watch: false })
  try {
    await svc.idle()
    const listing = await svc.tree({ root_id: 'notes', path: 'd0', cursor: null } as never)
    expect(listing.entries.some((e) => e.name === 'n0.md')).toBe(true)
    expect(listing.entries.filter((e) => !MemoryEntry.safeParse(e).success).map((e) => e.name)).toEqual([])
  } finally {
    svc.stop()
  }
})

test('two concurrent CLI rebuilds finish with a searchable index', async () => {
  const { cmdMemory } = await import('../src/memory/cli.ts')
  const home = homeWithNotes(MEMORY_INDEX_BATCH + 1)
  const run = async () => {
    const errors: string[] = []
    const code = await cmdMemory({ home } as never, ['reindex'], { out() {}, err: (line) => errors.push(line) })
    return { code, errors }
  }
  const results = await Promise.all([run(), run()])
  expect(results).toEqual([
    { code: 0, errors: [] },
    { code: 0, errors: [] },
  ])
  expect(committed(home).fts).toBe(MEMORY_INDEX_BATCH + 1)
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

test('a wiki link with an explicit txt extension opens the txt note', async () => {
  const home = homeWithNotes(1)
  const dir = join(home, 'agent/notes/d0')
  writeFileSync(join(dir, 'n0.md'), '[[plan.txt]]')
  writeFileSync(join(dir, 'plan.md'), 'Markdown plan')
  writeFileSync(join(dir, 'plan.txt'), 'Text plan')
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  try {
    await svc.idle()
    const note = await svc.read({ root_id: 'notes', path: 'd0/n0.md', offset: 0 } as never)
    expect(note.links?.[0]?.path).toBe('d0/plan.txt')
  } finally {
    svc.stop()
  }
})

test('the graph includes a resolved wiki link with a question mark in its name', async () => {
  const home = homeWithNotes(1)
  writeFileSync(join(home, 'agent/notes/d0/n0.md'), '[[why?]]')
  writeFileSync(join(home, 'agent/notes/d0/why?.md'), '# Why')
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  try {
    await svc.idle()
    const source = await svc.read({ root_id: 'notes', path: 'd0/n0.md', offset: 0 } as never)
    expect(source.links?.[0]?.path).toBe('d0/why?.md')
    expect(svc.graph().edges).toHaveLength(1)
  } finally {
    svc.stop()
  }
})

test('a graph opened during indexing shows note titles once indexing finishes', async () => {
  const home = homeWithNotes(MEMORY_INDEX_BATCH + 1)
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  try {
    svc.graph()
    await svc.idle()
    expect(
      svc
        .graph()
        .nodes.filter((n) => !n.t.startsWith('Note '))
        .map((n) => n.t),
    ).toEqual([])
  } finally {
    svc.stop()
  }
})

test('search uses the note heading when a code sample contains a heading', async () => {
  const home = homeWithNotes(1)
  const content = ['```markdown', '# Example heading', '```', '# Actual heading', 'findthisnote'].join('\n')
  writeFileSync(join(home, 'agent/notes/d0/n0.md'), content)
  const svc = new MemoryBrowser({ home, clock: fakeClock(), log: nullLogger, watch: false, switchOn: () => true })
  try {
    await svc.idle()
    const result = await svc.search({ q: 'findthisnote', root_ids: [], limit: 10, cursor: null } as never)
    expect(result.hits.map((hit) => hit.title)).toEqual(['Actual heading'])
  } finally {
    svc.stop()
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

test('attaching a truncated note: an edit inside the preview is detected, no edit is not', async () => {
  const { svc, file, prefix } = truncatedNote('tail')
  try {
    await svc.idle()
    const req = { root_id: 'notes', path: 'd0/n0.md' }
    const note = await svc.read({ ...req, offset: 0 } as never)
    expect(svc.checkRefs([{ kind: 'memory', ...req, sha256: note.sha256 }]).meta.memory_changed).toBeUndefined()
    writeFileSync(file, `b${prefix.slice(1)}tail`)
    expect(svc.checkRefs([{ kind: 'memory', ...req, sha256: note.sha256 }]).meta.memory_changed).toBe('true')
  } finally {
    svc.stop()
  }
})
