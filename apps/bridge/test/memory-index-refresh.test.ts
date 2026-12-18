// Issue 2057 review: when the bridge looks at the notes again, and what it does with the index it has made. A lookup builds an index only when
// there is none at all; the refresh (bridge start and its timer) follows the SET of files the memory scope shows (a copy with an old mtime, a rename,
// a delete, a folder that became private), removes its own index when Memory is off, and does not fight a newer kit. Invented names only.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { forgetIndexState, gazetteerPath, lookupNotes, refreshIndex } from '../src/memory/reflex.ts'

const KEYS = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HOME']
const saved: Record<string, string | undefined> = {}
let tmp = ''
let seq = 0
beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'index-refresh-')))
  process.env.HOME = join(tmp, 'home')
  process.env.XDG_STATE_HOME = join(tmp, 'state')
  process.env.XDG_CONFIG_HOME = join(tmp, 'cfg')
  mkdirSync(process.env.HOME)
})
afterAll(() => {
  for (const k of KEYS)
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  rmSync(tmp, { recursive: true, force: true })
})
beforeEach(() => forgetIndexState())

const note = (title: string) =>
  `---\ntitle: ${title}\ntype: person\ndescription: ${title} works on the launch\n---\n\n# ${title}\n\nText.\n`
function setup(files: Record<string, string>, roots = [{ id: 'n', path: 'notes' }]) {
  const dir = join(tmp, `c${++seq}`)
  const agent = join(dir, 'agent')
  const home = join(dir, 'apphome')
  mkdirSync(home, { recursive: true })
  mkdirSync(agent, { recursive: true })
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(agent, p, '..'), { recursive: true })
    writeFileSync(join(agent, p), t)
  }
  const writeCfg = (enabled = true) =>
    writeFileSync(
      join(home, 'memory.json'),
      JSON.stringify({
        version: 1,
        enabled,
        agent_dir: agent,
        roots: roots.map((r) => ({ ...r, label: r.id })),
        max_file_kb: 512,
      }),
      { mode: 0o600 },
    )
  writeCfg()
  let t = 1_700_000_000_000
  const cfg = { config: { memory_browser: true, threads: [] as never[], dev: { note_lookup: true } } }
  const ctx = {
    config: { config: cfg.config },
    env: { home },
    clock: { now: () => t },
    log: { warn: () => {} },
  } as never
  const real = realpathSync(agent)
  return {
    agent,
    real,
    home,
    ctx,
    cfg: cfg.config,
    writeCfg,
    file: gazetteerPath(real, process.env),
    advance: (ms: number) => (t += ms),
  }
}
const found = (s: ReturnType<typeof setup>, name: string) =>
  lookupNotes(s.ctx, `Ask ${name} about it`, `t${++seq}`).map((n) => n.path)
const listed = (s: ReturnType<typeof setup>) =>
  (JSON.parse(readFileSync(s.file, 'utf8')) as { notes: Array<{ p: string }> }).notes.map((n) => n.p).sort()
const base = { 'notes/people/ada-quill.md': note('Ada Quill') }

describe('a lookup builds only when there is no index at all (R1-5)', () => {
  test('with a usable index a lookup does no walk: a new note waits for the refresh', () => {
    const s = setup(base)
    expect(found(s, 'Ada Quill')).toHaveLength(1)
    writeFileSync(join(s.agent, 'notes/people/sam-ortega.md'), note('Sam Ortega'))
    s.advance(10 * 60_000)
    expect(found(s, 'Sam Ortega')).toEqual([])
    refreshIndex(s.ctx)
    expect(found(s, 'Sam Ortega')).toEqual(['people/sam-ortega.md'])
  })
})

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
  test('a rename (the time does not change) is followed', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    renameSync(join(s.agent, 'notes/people/ada-quill.md'), join(s.agent, 'notes/people/ada-q.md'))
    refreshIndex(s.ctx)
    expect(listed(s)).toEqual(['notes/people/ada-q.md'])
  })
  test('a delete is followed', () => {
    const s = setup({ ...base, 'notes/people/sam-ortega.md': note('Sam Ortega') })
    found(s, 'Ada Quill')
    rmSync(join(s.agent, 'notes/people/sam-ortega.md'))
    refreshIndex(s.ctx)
    expect(listed(s)).toEqual(['notes/people/ada-quill.md'])
  })
  test('nothing changed: the index file is not written again', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    const before = readFileSync(s.file, 'utf8')
    s.advance(120_000)
    refreshIndex(s.ctx)
    expect(readFileSync(s.file, 'utf8')).toBe(before)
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
  test('memory.json enabled: false', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    s.writeCfg(false)
    const later = new Date(Date.now() + 9000)
    utimesSync(join(s.home, 'memory.json'), later, later)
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
      JSON.stringify({ version: 1, format: 3, notes: [], alias: {}, title: {}, surname: {}, given: {} }),
    )
    refreshIndex(s.ctx)
    expect(existsSync(s.file)).toBe(true)
  })
  test('a thread with its own memory switch off does not take the index away from the others', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    ;(s.cfg.threads as unknown[]).push({ id: 'quiet', session_opts: { memory: false } })
    expect(lookupNotes(s.ctx, 'Ask Ada Quill', 'quiet')).toEqual([])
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
        format: 3,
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
  test('roots that do not cover wiki/ and give nothing: the kit file with notes stays', () => {
    const s = setup({ 'wiki/people/ada-quill.md': note('Ada Quill'), 'other/readme.txt': 'x' }, [
      { id: 'o', path: 'other' },
    ])
    mkdirSync(join(s.file, '..'), { recursive: true })
    const kit = JSON.stringify({
      version: 1,
      format: 3,
      notes: [{ p: 'wiki/people/ada-quill.md', t: 'Ada Quill', d: '', ty: 'person', e: 1, pe: 1 }],
      alias: {},
      title: { 'ada quill': [0] },
      surname: {},
      given: {},
      ordinary: [],
      caps: [],
      ignore: [],
    })
    writeFileSync(s.file, kit)
    refreshIndex(s.ctx)
    expect(readFileSync(s.file, 'utf8')).toBe(kit)
  })
  test('a file of a NEWER format is never overwritten; lookups use an index kept in memory', () => {
    const s = setup(base)
    mkdirSync(join(s.file, '..'), { recursive: true })
    const newer = JSON.stringify({ version: 1, format: 4, source: 'bridge', notes: [], future: true })
    writeFileSync(s.file, newer)
    expect(found(s, 'Ada Quill')).toEqual(['people/ada-quill.md'])
    refreshIndex(s.ctx)
    expect(readFileSync(s.file, 'utf8')).toBe(newer)
  })
})

describe('the kit hook goes quiet when Memory is off (R2-2)', () => {
  const off = (s: ReturnType<typeof setup>) => join(dirname(s.file), 'memory-reflex.off')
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
  test('memory.json enabled: false writes it; a lookup with Memory on again removes it', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    s.writeCfg(false)
    refreshIndex(s.ctx)
    expect(existsSync(off(s))).toBe(true)
    s.writeCfg(true)
    expect(found(s, 'Ada Quill')).toHaveLength(1)
    expect(existsSync(off(s))).toBe(false)
  })
  test("a marker somebody else wrote (the owner's own off switch) is never removed", () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    writeFileSync(off(s), 'off\n')
    refreshIndex(s.ctx)
    expect(existsSync(off(s))).toBe(true)
  })
  test('one thread with its own memory off writes no marker', () => {
    const s = setup(base)
    found(s, 'Ada Quill')
    ;(s.cfg.threads as unknown[]).push({ id: 'quiet', session_opts: { memory: false } })
    lookupNotes(s.ctx, 'Ask Ada Quill', 'quiet')
    expect(existsSync(off(s))).toBe(false)
  })
})
