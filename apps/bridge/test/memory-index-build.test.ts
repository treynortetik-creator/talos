// The bridge builds the name index itself from the memory roots set in Talos (issue 2057): no kit hook, no kit folder layout.
// Invented people only. The kit's own builder runs over the same notes to prove the bridge never lists a note the kit hides.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noteHidden } from '../src/memory/index-build.ts'
import { forgetIndexState, gazetteerPath, lookupNotes, refreshIndex } from '../src/memory/reflex.ts'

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
    expect(g.format).toBe(4)
    expect(g.source).toBe('bridge')
  })
  test('a bridge-built file of format 3 is replaced: it may list a note the current rule hides (#2049)', () => {
    const s = setup({ 'wiki/people/ada-quill.md': note('Ada Quill') }, [{ id: 'w', path: 'wiki' }])
    mkdirSync(join(s.file, '..'), { recursive: true })
    writeFileSync(
      s.file,
      JSON.stringify({
        version: 1,
        format: 3,
        source: 'bridge',
        notes: [{ p: 'wiki/old.md', t: 'Old' }],
        alias: {},
        title: {},
        surname: {},
        given: {},
      }),
    )
    expect(paths(s.ctx, 'Ask Ada Quill')).toEqual(['people/ada-quill.md'])
    expect(JSON.parse(readFileSync(s.file, 'utf8')).format).toBe(4)
  })
  test('an EMPTY index is never written over an older kit file: the kit rebuilds it, so a note it may list is not lost (#2049)', () => {
    // the only note under the root is private: the bridge builds nothing. The kit's own format-3 file lists a note, and the kit keeps
    // what it finds at its own format only when it is current; an empty format-4 file over it would hide every note for good.
    const s = setup({ 'wiki/people/secret.md': note('Secret Person', 'private: true\n') }, [{ id: 'w', path: 'wiki' }])
    mkdirSync(join(s.file, '..'), { recursive: true })
    const old = JSON.stringify({
      version: 1,
      format: 3,
      source: 'kit',
      notes: [{ p: 'wiki/people/open.md', t: 'Open Person' }],
      alias: {},
      title: {},
      surname: {},
      given: {},
    })
    writeFileSync(s.file, old)
    const lines: string[] = []
    ;(s.ctx as unknown as { log: { warn: (m: string) => void } }).log.warn = (m: string) => lines.push(m)
    // fails soft: several messages and refreshes in a row give no pointer, no error, ONE log line, and the old file stays as it was
    for (let i = 0; i < 5; i++) {
      expect(paths(s.ctx, 'Ask Open Person')).toEqual([])
      s.advance(120_000)
      refreshIndex(s.ctx)
    }
    expect(lines).toHaveLength(1)
    expect(readFileSync(s.file, 'utf8')).toBe(old)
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
