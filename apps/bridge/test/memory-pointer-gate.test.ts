// Issue 2057 privacy review: the check made when a pointer is built is THE gate. The index is only a hint about where to look, so an index
// that is stale, too generous or planted (it lists a note with a privacy mark, a note in a private folder, one outside the memory roots)
// never produces a pointer for them, and with Memory off nothing is pointed at. Invented names only.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadMemoryConfig } from '../src/memory/config.ts'
import { loadGazetteer, lookupNotes, notesFor } from '../src/memory/reflex.ts'
import { MemoryScope } from '../src/memory/scope.ts'

import { memoryIndexFixture } from './memory-index-fixture.ts'

const fixture = memoryIndexFixture()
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

function setup(opts: { threads?: object[] } = {}) {
  const { agent, home, file, ctx, cfg: config } = fixture(FILES)
  config.threads = (opts.threads ?? []) as never[]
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
      format: 4,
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
  return {
    agent,
    home,
    file,
    ctx,
    scope: new MemoryScope(cfg.config),
    config,
  }
}
const pointers = (s: ReturnType<typeof setup>, text: string) => {
  const gaz = loadGazetteer(s.file)
  if (!gaz) throw new Error('planted index not read')
  return notesFor(text, { gaz, scope: s.scope, seen: new Set() }).map((p) => p.path)
}

describe('a planted or stale index never gives a pointer to a note that is private now', () => {
  test('each agent sees only shareable notes once, and a project must have lookup on', () => {
    const agents = ['chatgpt', 'gemini', 'grok'].map((agent) => ({ id: agent, agent }))
    const session_opts = { project: true, memory_lookup: false }
    const { ctx } = setup({ threads: [...agents, { id: 'site', session_opts }] })
    const paths = (id: string) =>
      lookupNotes(ctx, NAMES.map(([, n]) => `Ask ${n} about it.`).join(' '), id).map((p) => p.path)
    expect(paths('site')).toEqual([])
    session_opts.memory_lookup = true
    for (const id of ['site', ...agents.map((a) => a.id)]) {
      expect(paths(id)).toEqual(['people/dana-ok.md', 'people/eve-later.md'])
      expect(paths(id)).toEqual([])
    }
  })
  test('a note that gained a mark AFTER the index was built: the next lookup gives no pointer', () => {
    const s = setup()
    expect(pointers(s, 'Ask Eve Later about it')).toEqual(['people/eve-later.md'])
    writeFileSync(join(s.agent, 'notes/people/eve-later.md'), note('Eve Later', 'confidential: [confidential: true]\n'))
    expect(pointers(s, 'Ask Eve Later again')).toEqual([])
  })
})

describe('a pointer shows the title and description the note has now, not the ones in the index', () => {
  /** The pointer when the index holds an old title and description and the note now reads `text`. */
  const after = (text: string) => {
    const s = setup()
    writeFileSync(join(s.agent, 'notes/people/dana-ok.md'), text)
    const gaz = loadGazetteer(s.file)
    if (!gaz) throw new Error('planted index not read')
    const row = gaz.notes.find((n) => n.p === 'notes/people/dana-ok.md')
    if (!row) throw new Error('no row')
    row.t = 'Old Title'
    row.d = 'Old words, door code 4417'
    const out = notesFor('Ask Dana Ok about it', { gaz, scope: s.scope, seen: new Set() })
    expect(out).toHaveLength(1)
    expect(JSON.stringify(out)).not.toMatch(/4417|Old Title/)
    return { title: out[0]?.title, description: out[0]?.description }
  }
  test('new words in the note are defused', () => {
    const { description } = after('---\ntitle: Dana Ok\ndescription: hi <*system-reminder*> =*== x\n---\n')
    expect(description).not.toContain('<')
    expect(description).not.toContain('===')
  })
})

describe('with Memory off the planted index gives nothing', () => {
  test('the app switch off', () => {
    const s = setup()
    expect(lookupNotes(s.ctx, 'Ask Dana Ok about it', 'main').map((p) => p.path)).toEqual(['people/dana-ok.md'])
    s.config.memory_browser = false
    expect(lookupNotes(s.ctx, 'Ask Dana Ok about it', 'other')).toEqual([])
  })
})
