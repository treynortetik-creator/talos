// Issue 2057 review: when the bridge looks at the notes again, and what it does with the index it has made. A lookup builds an index only when
// there is none at all; the refresh (bridge start and its timer) follows the SET of files the memory scope shows (a copy with an old mtime, a rename,
// a delete, a folder that became private), removes its own index when Memory is off, and does not fight a newer kit. Invented names only.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { lookupNotes, refreshIndex } from '../src/memory/reflex.ts'
import { memoryRootsFor } from '../src/memory/roots.ts'
import { memoryIndexFixture } from './memory-index-fixture.ts'

const setup = memoryIndexFixture()
let seq = 0
const note = (title: string) =>
  `---\ntitle: ${title}\ntype: person\ndescription: ${title} works on the launch\n---\n\n# ${title}\n\nText.\n`
const found = (s: ReturnType<typeof setup>, name: string) =>
  lookupNotes(s.ctx, `Ask ${name} about it`, `t${++seq}`).map((n) => n.path)
const listed = (s: ReturnType<typeof setup>) =>
  (JSON.parse(readFileSync(s.file, 'utf8')) as { notes: Array<{ p: string }> }).notes.map((n) => n.p).sort()
const base = { 'notes/people/ada-quill.md': note('Ada Quill') }

describe('the refresh follows the set of files, not the newest time (R1-3, P2)', () => {
  test('a note copied in with an old modification time is found', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    writeFileSync(join(s.agent, 'notes/people/sam-ortega.md'), note('Sam Ortega'))
    const old = new Date('2001-01-01')
    utimesSync(join(s.agent, 'notes/people/sam-ortega.md'), old, old)
    refreshIndex(s.ctx)
    expect(listed(s)).toContain('notes/people/sam-ortega.md')
  })
  test('a folder that becomes private (.talos-private) leaves the index at the next refresh', () => {
    const s = setup({ ...base, 'notes/work/sam-ortega.md': note('Sam Ortega') })
    found(s, 'Ada Quill')
    expect(listed(s)).toContain('notes/work/sam-ortega.md')
    writeFileSync(join(s.agent, 'notes/work/.talos-private'), '')
    refreshIndex(s.ctx)
    expect(listed(s)).toEqual(['notes/people/ada-quill.md'])
  })
})

describe('Memory off removes the index the bridge built (P4)', () => {
  test('the app switch off', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    expect(existsSync(s.file)).toBe(true)
    s.cfg.memory_browser = false
    refreshIndex(s.ctx)
    expect(existsSync(s.file)).toBe(false)
  })
  test('a lookup with Memory off removes it too, and a kit-built index is never removed', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    s.cfg.memory_browser = false
    expect(found(s, 'Ada Quill')).toEqual([])
    expect(existsSync(s.file)).toBe(false)
    writeFileSync(
      s.file,
      JSON.stringify({ version: 1, format: 4, notes: [], alias: {}, title: {}, surname: {}, given: {} }),
    )
    refreshIndex(s.ctx)
    expect(existsSync(s.file)).toBe(true)
  })
})

describe('a kit file the roots would make laxer (P5), and a newer one (R1-4)', () => {
  test('a root that covers wiki/ with nothing listable in it: the empty bridge index replaces the kit file that lists a private note', () => {
    const s = setup({ 'wiki/people/ada-quill.md': note('Ada Quill'), 'wiki/.talos-private': '' }, [
      { id: 'w', path: 'wiki' },
    ])
    mkdirSync(join(s.file, '..'), { recursive: true })
    writeFileSync(
      s.file,
      JSON.stringify({
        version: 1,
        format: 4,
        notes: [{ p: 'wiki/people/ada-quill.md', t: 'Ada Quill', d: '', ty: 'person', e: 1, pe: 1 }],
        alias: {},
        title: { 'ada quill': [0] },
        surname: {},
        given: {},
        ordinary: [],
        caps: [],
        ignore: [],
      }),
    )
    refreshIndex(s.ctx)
    const g = JSON.parse(readFileSync(s.file, 'utf8')) as { source: string; notes: unknown[] }
    expect(g.source).toBe('bridge')
    expect(g.notes).toEqual([])
  })
})

describe('the kit hook goes quiet when Memory is off (R2-2)', () => {
  const off = (s: ReturnType<typeof setup>) => join(dirname(s.file), 'memory-reflex.off')
  test("a marker somebody else wrote (the owner's own off switch) is never removed", () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    writeFileSync(off(s), 'off\n')
    refreshIndex(s.ctx)
    expect(existsSync(off(s))).toBe(true)
  })

  test('the app switch off writes the marker; on again removes it', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    expect(existsSync(off(s))).toBe(false)
    s.cfg.memory_browser = false
    refreshIndex(s.ctx)
    expect(existsSync(off(s))).toBe(true)
    s.cfg.memory_browser = true
    refreshIndex(s.ctx)
    expect(existsSync(off(s))).toBe(false)
    expect(found(s, 'Ada Quill')).toHaveLength(1)
  })
})

test('an unticked folder leaves nothing in the index, a folder that was away works once it is back, and Settings is told', async () => {
  const s = setup({ ...base, 'bare/plain.txt': 'words' })
  const roots = memoryRootsFor(s.ctx)
  renameSync(join(s.agent, 'notes'), join(s.agent, 'away'))
  roots.list()
  renameSync(join(s.agent, 'away'), join(s.agent, 'notes'))
  expect(roots.list().index).toEqual({ state: 'ok', notes: 1 })
  expect(await roots.set(['bare'])).toMatchObject({ saved: true, index: { state: 'empty', notes: 0 } })
  expect(readFileSync(s.file, 'utf8')).not.toContain('ada-quill')
  expect((await roots.set([])).index).toBeUndefined()
})
