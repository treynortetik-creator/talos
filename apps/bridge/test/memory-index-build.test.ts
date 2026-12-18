// The bridge builds the name index itself from the memory roots set in Talos (issue 2057): no kit hook, no kit folder layout.
// Invented people only. The kit's own builder runs over the same notes to prove the bridge never lists a note the kit hides.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMemoryConfig } from '../src/memory/config.ts'
import { buildIndex, NEVER_SINGLE, noteHidden } from '../src/memory/index-build.ts'
import { forgetIndexState, gazetteerPath, lookupNotes, refreshIndex } from '../src/memory/reflex.ts'
import { MemoryScope } from '../src/memory/scope.ts'

const KIT = join(import.meta.dir, '..', '..', '..', 'kit')
const KEYS = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HOME', 'TALOS_MEMORY_REFLEX_OFF']
const saved: Record<string, string | undefined> = {}
let tmp = ''
let seq = 0
let ALL: Array<[string, string]> = [] // every hidden and shown case, for the parity corpus

beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'index-build-')))
  process.env.HOME = join(tmp, 'home')
  process.env.XDG_STATE_HOME = join(tmp, 'state')
  process.env.XDG_CONFIG_HOME = join(tmp, 'cfg')
  mkdirSync(process.env.HOME)
})
beforeEach(() => forgetIndexState())
afterAll(() => {
  for (const k of KEYS)
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  rmSync(tmp, { recursive: true, force: true })
})

const note = (title: string, extra = '', body = 'Some text about them.') =>
  `---\ntitle: ${title}\ntype: person\ndescription: ${title} works on the launch\n${extra}---\n\n# ${title}\n\n${body}\n`

/** An agent folder with the given files (path -> text) and a memory.json naming `roots`. Returns what a test needs. */
function setup(files: Record<string, string>, roots: Array<{ id: string; path: string }>) {
  const dir = join(tmp, `case-${++seq}`)
  const agent = join(dir, 'agent')
  const home = join(dir, 'apphome')
  mkdirSync(home, { recursive: true })
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(agent, p, '..'), { recursive: true })
    writeFileSync(join(agent, p), text)
  }
  writeFileSync(
    join(home, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled: true,
      agent_dir: agent,
      roots: roots.map((r) => ({ ...r, label: r.id })),
      max_file_kb: 512,
    }),
    { mode: 0o600 },
  )
  let t = 1_700_000_000_000
  const ctx = {
    config: { config: { memory_browser: true, threads: [], dev: { note_lookup: true } } },
    env: { home },
    clock: { now: () => t },
    log: { warn: () => {} },
  } as never
  return { agent, home, ctx, advance: (ms: number) => (t += ms), file: gazetteerPath(realpathSync(agent), process.env) }
}
const paths = (ctx: never, text: string, thread = 'main') => lookupNotes(ctx, text, thread).map((n) => n.path)

describe('the bridge builds the index itself', () => {
  test('no gazetteer.json and no kit: a note in a memory root named in Talos is pointed at (the 2057 machine)', () => {
    const s = setup({ 'notes/people/ada-quill.md': note('Ada Quill') }, [{ id: 'n', path: 'notes' }])
    expect(paths(s.ctx, 'Please ask Ada Quill about the launch')).toEqual(['people/ada-quill.md'])
    const g = JSON.parse(readFileSync(s.file, 'utf8'))
    expect(g.format).toBe(3)
    expect(g.source).toBe('bridge')
  })
  test('a file of an older format is replaced, not refused', () => {
    const s = setup({ 'wiki/people/ada-quill.md': note('Ada Quill') }, [{ id: 'w', path: 'wiki' }])
    mkdirSync(join(s.file, '..'), { recursive: true })
    writeFileSync(s.file, JSON.stringify({ version: 1, notes: [], alias: {}, title: {}, surname: {}, given: {} }))
    expect(paths(s.ctx, 'Ask Ada Quill')).toEqual(['people/ada-quill.md'])
  })
  test('a note added later is found by the refresh, not by a lookup (no walk per message)', () => {
    const s = setup({ 'wiki/people/ada-quill.md': note('Ada Quill') }, [{ id: 'w', path: 'wiki' }])
    expect(paths(s.ctx, 'Ask Ada Quill')).toHaveLength(1)
    writeFileSync(join(s.agent, 'wiki/people/sam-ortega.md'), note('Sam Ortega'))
    const later = new Date(Date.now() + 5000)
    utimesSync(join(s.agent, 'wiki/people/sam-ortega.md'), later, later)
    expect(paths(s.ctx, 'Ask Sam Ortega')).toEqual([])
    s.advance(120_000)
    expect(paths(s.ctx, 'Ask Sam Ortega')).toEqual([]) // a lookup never walks
    refreshIndex(s.ctx) // the bridge's own refresh (start, then a timer) does
    expect(paths(s.ctx, 'Ask Sam Ortega')).toEqual(['people/sam-ortega.md'])
  })
  test('a change of the memory roots rebuilds at once', () => {
    const s = setup(
      { 'wiki/people/ada-quill.md': note('Ada Quill'), 'other/people/sam-ortega.md': note('Sam Ortega') },
      [{ id: 'w', path: 'wiki' }],
    )
    expect(paths(s.ctx, 'Ask Sam Ortega')).toEqual([])
    writeFileSync(
      join(s.home, 'memory.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        agent_dir: s.agent,
        roots: [
          { id: 'w', label: 'w', path: 'wiki' },
          { id: 'o', label: 'o', path: 'other' },
        ],
        max_file_kb: 512,
      }),
      { mode: 0o600 },
    )
    const later = new Date(Date.now() + 9000)
    utimesSync(join(s.home, 'memory.json'), later, later)
    refreshIndex(s.ctx)
    expect(paths(s.ctx, 'Ask Sam Ortega')).toEqual(['people/sam-ortega.md'])
  })
  test('a root outside the memory scope is never indexed: a note under a folder marked private stays out', () => {
    const s = setup(
      {
        'wiki/people/ada-quill.md': note('Ada Quill'),
        'wiki/secret/sam-ortega.md': note('Sam Ortega'),
        'wiki/secret/.talos-private': '',
      },
      [{ id: 'w', path: 'wiki' }],
    )
    expect(paths(s.ctx, 'Ask Sam Ortega')).toEqual([])
    expect(paths(s.ctx, 'Ask Ada Quill')).toEqual(['people/ada-quill.md'])
  })
})

describe('what the index hides (the kit rule, failing closed)', () => {
  const hidden: Array<[string, string]> = [
    ['confidential: true', note('X Y', 'confidential: true\n')],
    ['confidential: Yes', note('X Y', 'confidential: Yes\n')],
    ['confidential: "yes" quoted', note('X Y', 'confidential: "yes"\n')],
    ['confidential: anything unclear', note('X Y', 'confidential: maybe\n')],
    ['archived: 1', note('X Y', 'archived: 1\n')],
    ['status: superseded', note('X Y', 'status: superseded by [[x]]\n')],
    ['status: Archived.', note('X Y', 'status: Archived.\n')],
    ['an indented mark', note('X Y', 'meta:\n  confidential: yes\n')],
    ['a mark in a flow mapping', note('X Y', 'meta: {confidential: true}\n')],
    ['a mark under a list item', note('X Y', 'meta:\n  - confidential: true\n')],
    ['a repeated key, one of them yes', note('X Y', 'confidential: false\nconfidential: true\n')],
    ['an empty key with a comment then a value', note('X Y', 'confidential:\n# why\n  true\n')],
    ['extra-sensitive privacy', note('X Y', 'privacy: EXTRA-SENSITIVE\n')],
    ['a block that never closes', '---\ntitle: X Y\ntype: person\n\n# X Y\nno closing fence\n'],
    ['a folded value that could hide a mark', note('X Y', 'about: >\n  confidential: yes\n')],
    ['a zero-width mark', note('X Y', 'confi​dential: true\n')],
  ]
  for (const [name, text] of hidden) test(`hidden: ${name}`, () => expect(noteHidden(Buffer.from(text))).toBe(true))
  const shown_: Array<[string, string]> = [
    ['plain', note('X Y')],
    ['confidential: false', note('X Y', 'confidential: false\n')],
    ['confidential: no, archived: off', note('X Y', 'confidential: no\narchived: off\n')],
    ['aliases as a list', note('X Y', 'aliases:\n  - Ex\n  - Why\n')],
    ['no frontmatter at all', '# X Y\n\njust text\n'],
    ['a status that is not a retirement', note('X Y', 'status: active\n')],
    ['a mark with a trailing comment (the kit reads it as no)', note('X Y', 'confidential: false # checked\n')],
  ]
  for (const [name, text] of shown_) test(`shown: ${name}`, () => expect(noteHidden(Buffer.from(text))).toBe(false))
  ALL = [...hidden, ...shown_]
  test('a UTF-16 note is read as the kit reads it: shown when ordinary, hidden when it carries a mark', () => {
    expect(noteHidden(Buffer.from(`\uFEFF${note('X Y')}`, 'utf16le'))).toBe(false)
    expect(noteHidden(Buffer.from(`\uFEFF${note('X Y', 'confidential: true\n')}`, 'utf16le'))).toBe(true)
  })
})

describe('parity with the kit builder (wiki-gazetteer.py) over one corpus', () => {
  test('the bridge lists no note the kit hides, and the same notes for the plain ones', () => {
    const files: Record<string, string> = {
      'wiki/people/ada-quill.md': note('Ada Quill', 'aliases: [Addie]\n'),
      'wiki/people/sam-jones.md': note('Sam Jones'),
      'wiki/people/sam-ortega.md': note('Sam Ortega'),
      'wiki/people/hidden-one.md': note('Hidden One', 'confidential: true\n'),
      'wiki/people/hidden-two.md': note('Hidden Two', 'confidential: "yes"\n'),
      'wiki/people/hidden-three.md': note('Hidden Three', 'meta:\n  archived: true\n'),
      'wiki/people/old-one.md': note('Old One', 'status: superseded\n'),
      'wiki/projects/atlas-launch.md': note('Atlas Launch').replace('type: person', 'type: project'),
      'wiki/personal/diary.md': note('Diary Person'),
      ...Object.fromEntries(ALL.map(([, t], i) => [`wiki/cases/case-${i}.md`, t.replace(/X Y/g, `Case Person ${i}`)])),
    }
    const s = setup(files, [{ id: 'w', path: 'wiki' }])
    // the kit's builder, in an agent folder that carries it
    mkdirSync(join(s.agent, 'hooks'), { recursive: true })
    mkdirSync(join(s.agent, 'scripts'), { recursive: true })
    cpSync(join(KIT, 'hooks'), join(s.agent, 'hooks'), { recursive: true })
    for (const f of ['wiki-gazetteer.py', '_agent_root.py', '_talos_layout.py'])
      cpSync(join(KIT, 'scripts', f), join(s.agent, 'scripts', f))
    const outFile = join(tmp, `kit-${seq}.json`)
    const run = spawnSync('python3', [join(s.agent, 'scripts', 'wiki-gazetteer.py'), '--out', outFile], {
      cwd: s.agent,
      env: { ...process.env, CLAUDE_PROJECT_DIR: s.agent, PYTHONDONTWRITEBYTECODE: '1' },
      encoding: 'utf8',
    })
    expect(run.status).toBe(0)
    const kit = JSON.parse(readFileSync(outFile, 'utf8')) as { notes: Array<{ p: string }> }
    paths(s.ctx, 'warm up the index') // builds it
    const mine = JSON.parse(readFileSync(s.file, 'utf8')) as { notes: Array<{ p: string }> }
    const kitSet = new Set(kit.notes.map((n) => n.p).filter((p) => p !== 'wiki/me.md'))
    const mineSet = new Set(mine.notes.map((n) => n.p))
    for (const p of mineSet) expect(kitSet.has(p)).toBe(true) // never more than the kit shows
    expect([...mineSet].sort()).toEqual([...kitSet].sort()) // and the same notes in, none more and none fewer
    for (const p of ['wiki/people/hidden-one.md', 'wiki/people/hidden-three.md', 'wiki/personal/diary.md'])
      expect(mineSet.has(p)).toBe(false)
  })
})

describe('the words that are never a name', () => {
  test("the bridge's list is the kit's (hooks/_talos_names.py NEVER_SINGLE, which the gazetteer builder and the hook's alias rule share)", () => {
    const r = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        'import sys, json; sys.path.insert(0, sys.argv[1]); import _talos_names as N; print(json.dumps(sorted(N.NEVER_SINGLE)))',
        join(KIT, 'hooks'),
      ],
      { encoding: 'utf8' },
    )
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual([...NEVER_SINGLE].sort())
  })
})

describe('the match tables: the bridge builder and the kit builder over one invented wiki, one pinned word list', () => {
  const PIN = `
import sys, os, runpy, builtins
_open = builtins.open
def pinned(p, *a, **k):
    if p == "/usr/share/dict/words": p = os.environ["PIN_WORDS"]
    elif p == "/usr/share/dict/propernames": p = os.environ["PIN_NAMES"]
    return _open(p, *a, **k)
builtins.open = pinned
script, wiki, out = sys.argv[1:4]
sys.argv = ["wiki-gazetteer.py", "--wiki", wiki, "--repo", wiki, "--out", out, "--quiet"]
runpy.run_path(script, run_name="__main__")
`
  test('alias, title, surname, given, ordinary, caps, ignore and the notes themselves are the same', () => {
    const dir = join(tmp, `tables-${++seq}`)
    const agent = join(dir, 'agent')
    mkdirSync(agent, { recursive: true })
    cpSync(join(import.meta.dir, 'fixtures', 'reflex', 'agent', 'wiki'), join(agent, 'wiki'), { recursive: true })
    // a few more invented notes: an alias that is a first name, an all-caps name, a word that is also ordinary English
    writeFileSync(join(agent, 'wiki/orgs/ikea-like.md'), '---\ntitle: NOVA\ntype: org\n---\n\n# NOVA\n')
    writeFileSync(
      join(agent, 'wiki/projects/ready.md'),
      '---\ntitle: Ready\ntype: project\n---\n\n# Ready\n\nready ready ready\n',
    )
    const words = join(dir, 'words.txt')
    const names = join(dir, 'propernames.txt')
    writeFileSync(words, 'ready\natlas\nmap\nreading\ngrant\nstill\nteam\nnova\n')
    writeFileSync(names, 'Ada\nBen\nCarla\nGrace\nSam\nDev\nMina\nOkafor\nQuillen\n')
    const home = join(dir, 'apphome')
    mkdirSync(home)
    writeFileSync(
      join(home, 'memory.json'),
      JSON.stringify({
        version: 1,
        enabled: true,
        agent_dir: agent,
        roots: [{ id: 'w', label: 'W', path: 'wiki' }],
        max_file_kb: 512,
      }),
      { mode: 0o600 },
    )
    const cfg = loadMemoryConfig(home)
    if (!cfg.ok) throw new Error(cfg.message)
    const cfgDir = join(dir, 'cfg')
    mkdirSync(cfgDir)
    const mine = buildIndex(new MemoryScope(cfg.config), {
      now: 0,
      rootsSig: 'x',
      configDir: cfgDir,
      dictionary: words,
      propernames: names,
    })
    const out = join(dir, 'kit.json')
    const r = spawnSync('python3', ['-c', PIN, join(KIT, 'scripts', 'wiki-gazetteer.py'), join(agent, 'wiki'), out], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: '1',
        XDG_CONFIG_HOME: cfgDir,
        XDG_STATE_HOME: join(dir, 'state'),
        PIN_WORDS: words,
        PIN_NAMES: names,
      },
    })
    expect(r.status).toBe(0)
    const kit = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>
    const keys = (o: unknown) => Object.keys(o as object).sort()
    for (const t of ['alias', 'title', 'surname', 'given'] as const)
      expect({ t, k: keys(mine[t]) }).toEqual({ t, k: keys(kit[t]) })
    for (const t of ['ordinary', 'caps', 'ignore'] as const)
      expect({ t, k: [...mine[t]].sort() }).toEqual({ t, k: [...(kit[t] as string[])].sort() })
    const strip = (n: { p: string; t: string; d: string; e: number; pe: number }) => ({
      p: n.p.replace(/^wiki\//, ''),
      t: n.t,
      d: n.d,
      e: n.e,
      pe: n.pe,
    })
    // the order of notes in the file is not a rule (the kit walks folder by folder, the scope entry by entry); the set is
    const bySet = (xs: Array<{ p: string }>) => [...xs].sort((x, y) => (x.p < y.p ? -1 : 1))
    expect((bySet(mine.notes) as Array<Parameters<typeof strip>[0]>).map(strip)).toEqual(
      (bySet(kit.notes as Array<{ p: string }>) as Array<Parameters<typeof strip>[0]>).map(strip),
    )
    expect(mine.title.nova).toBeDefined()
  })
})

describe('the index names the roots it was built from (R2-2)', () => {
  test('roots holds each root folder, relative to the agent folder, for the kit hook to hold pointers to', () => {
    const s = setup(
      { 'notes/people/ada-quill.md': note('Ada Quill'), 'wiki/people/sam-ortega.md': note('Sam Ortega') },
      [
        { id: 'n', path: 'notes' },
        { id: 'w', path: './wiki/' },
      ],
    )
    lookupNotes(s.ctx, 'Ask Ada Quill', 't1')
    const g = JSON.parse(readFileSync(s.file, 'utf8')) as { roots?: string[] }
    expect(g.roots).toEqual(['notes', 'wiki'])
  })
})
