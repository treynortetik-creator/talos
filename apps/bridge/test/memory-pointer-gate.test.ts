// Issue 2057 privacy review: the check made when a pointer is built is THE gate. The index is only a hint about where to look, so an index
// that is stale, too generous or planted (it lists a note with a privacy mark, a note in a private folder, one outside the memory roots)
// never produces a pointer for them, and with Memory off nothing is pointed at. Invented names only.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMemoryConfig } from '../src/memory/config.ts'
import { forgetIndexState, gazetteerPath, loadGazetteer, lookupNotes, notesFor } from '../src/memory/reflex.ts'
import { MemoryScope } from '../src/memory/scope.ts'

const KEYS = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HOME']
const saved: Record<string, string | undefined> = {}
let tmp = ''
let seq = 0
beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'pointer-gate-')))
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

const note = (title: string, extra = '') =>
  `---\ntitle: ${title}\ntype: person\ndescription: ${title} works on the launch\n${extra}---\n\n# ${title}\n\nText.\n`
const FILES = {
  'notes/people/ann-example.md': note('Ann Example', 'confidential: true\n'),
  'notes/hidden/bob-sample.md': note('Bob Sample'),
  'notes/hidden/.talos-private': '',
  'elsewhere/carla-test.md': note('Carla Test'),
  'notes/people/dana-ok.md': note('Dana Ok'),
  'notes/people/eve-later.md': note('Eve Later'),
}
const NAMES: Array<[string, string]> = [
  ['notes/people/ann-example.md', 'Ann Example'],
  ['notes/hidden/bob-sample.md', 'Bob Sample'],
  ['elsewhere/carla-test.md', 'Carla Test'],
  ['notes/people/dana-ok.md', 'Dana Ok'],
  ['notes/people/eve-later.md', 'Eve Later'],
]

function setup(opts: { enabled?: boolean } = {}) {
  const dir = join(tmp, `c${++seq}`)
  const agent = join(dir, 'agent')
  const home = join(dir, 'apphome')
  mkdirSync(home, { recursive: true })
  for (const [p, t] of Object.entries(FILES)) {
    mkdirSync(join(agent, p, '..'), { recursive: true })
    writeFileSync(join(agent, p), t)
  }
  writeFileSync(
    join(home, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled: opts.enabled ?? true,
      agent_dir: agent,
      roots: [{ id: 'n', label: 'N', path: 'notes' }],
      max_file_kb: 512,
    }),
    { mode: 0o600 },
  )
  // a planted index: it lists every note above, as a bridge-built file of the current format with the right roots
  const real = realpathSync(agent)
  const file = gazetteerPath(real, process.env)
  mkdirSync(join(file, '..'), { recursive: true })
  const title: Record<string, number[]> = {}
  const given: Record<string, number[]> = {}
  NAMES.forEach(([, t], i) => {
    title[t.toLowerCase()] = [i]
    given[(t.split(' ')[0] as string).toLowerCase()] = [i]
  })
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      format: 3,
      source: 'kit',
      notes: NAMES.map(([p, t]) => ({ p, t, d: '', ty: 'person', e: 1, pe: 1 })),
      alias: {},
      title,
      surname: {},
      given,
      ordinary: [],
      caps: [],
      ignore: [],
    }),
  )
  const cfg = loadMemoryConfig(home)
  if (!cfg.ok) throw new Error(cfg.message)
  const t = 1_700_000_000_000
  const ctx = {
    config: { config: { memory_browser: true, threads: [], dev: { note_lookup: true } } },
    env: { home },
    clock: { now: () => t },
    log: { warn: () => {} },
  } as never
  return {
    agent,
    home,
    file,
    ctx,
    scope: new MemoryScope(cfg.config),
    configOf: () => ctx as { config: { config: { memory_browser: boolean } } },
  }
}
const pointers = (s: ReturnType<typeof setup>, text: string) => {
  const gaz = loadGazetteer(s.file)
  if (!gaz) throw new Error('planted index not read')
  return notesFor(text, { gaz, scope: s.scope, seen: new Set() }).map((p) => p.path)
}

describe('a planted or stale index never gives a pointer to a note that is private now', () => {
  test('control: an ordinary listed note is pointed at', () => {
    expect(pointers(setup(), 'Ask Dana Ok about it')).toEqual(['people/dana-ok.md'])
  })
  test('a note with a privacy mark in its own frontmatter', () => {
    expect(pointers(setup(), 'Ask Ann Example about it')).toEqual([])
  })
  test('a note under a folder marked .talos-private', () => {
    expect(pointers(setup(), 'Ask Bob Sample about it')).toEqual([])
  })
  test('a note outside every memory root', () => {
    expect(pointers(setup(), 'Ask Carla Test about it')).toEqual([])
  })
  test('a note that gained a mark AFTER the index was built: the next lookup gives no pointer', () => {
    const s = setup()
    expect(pointers(s, 'Ask Eve Later about it')).toEqual(['people/eve-later.md'])
    writeFileSync(join(s.agent, 'notes/people/eve-later.md'), note('Eve Later', 'confidential: [confidential: true]\n'))
    expect(pointers(s, 'Ask Eve Later again')).toEqual([])
  })
  test('a mark written as a flow pair is caught at pointer time too', () => {
    const s = setup()
    writeFileSync(join(s.agent, 'notes/people/dana-ok.md'), note('Dana Ok', 'tags: [confidential: true]\n'))
    expect(pointers(s, 'Ask Dana Ok about it')).toEqual([])
  })
})

describe('with Memory off the planted index gives nothing', () => {
  test('the app switch off', () => {
    const s = setup()
    expect(lookupNotes(s.ctx, 'Ask Dana Ok about it', 'main').map((p) => p.path)).toEqual(['people/dana-ok.md'])
    s.configOf().config.config.memory_browser = false
    expect(lookupNotes(s.ctx, 'Ask Dana Ok about it', 'other')).toEqual([])
  })
  test('memory.json says enabled: false', () => {
    const s = setup({ enabled: false })
    expect(lookupNotes(s.ctx, 'Ask Dana Ok about it', 'main')).toEqual([])
  })
})
