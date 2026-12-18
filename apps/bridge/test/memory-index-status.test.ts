// Issue 2057, step 5: no silent empty result. Memory folders are set in Talos but there is no usable name index: `talos-app memory show`
// and the doctor say so (the app's Settings has no slot for it yet), and the bridge logs it once. Invented names only.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noteIndexCheck } from '../src/doctor-memory.ts'
import { indexStatus } from '../src/memory/index-status.ts'
import { forgetIndexState, gazetteerPath, indexProblem, lookupNotes } from '../src/memory/reflex.ts'

const KEYS = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HOME']
const saved: Record<string, string | undefined> = {}
let tmp = ''
let seq = 0

beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k]
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'index-status-')))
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

function setup(files: Record<string, string>, rootPath = 'notes', enabled = true) {
  const dir = join(tmp, `c${++seq}`)
  const agent = join(dir, 'agent')
  const home = join(dir, 'apphome')
  mkdirSync(join(agent, rootPath), { recursive: true })
  mkdirSync(home, { recursive: true })
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(agent, p, '..'), { recursive: true })
    writeFileSync(join(agent, p), t)
  }
  writeFileSync(
    join(home, 'memory.json'),
    JSON.stringify({
      version: 1,
      enabled,
      agent_dir: agent,
      roots: [{ id: 'n', label: 'N', path: rootPath }],
      max_file_kb: 512,
    }),
    { mode: 0o600 },
  )
  let t = 1_700_000_000_000
  const warns: Array<[string, unknown]> = []
  const ctx = {
    config: { config: { memory_browser: true, threads: [], dev: { note_lookup: true } } },
    env: { home },
    clock: { now: () => t },
    log: { warn: (m: string, f: unknown) => warns.push([m, f]) },
  } as never
  return { agent: realpathSync(agent), home, ctx, warns, advance: (ms: number) => (t += ms) }
}
const ada = '---\ntitle: Ada Quill\ntype: person\n---\n\n# Ada Quill\n'

describe('the state of the name index, for memory show and the doctor', () => {
  test('nothing set up: no status (nothing is expected)', () => {
    const s = setup({}, 'notes', false)
    expect(indexStatus(s.home)).toBeNull()
  })
  test('folders set, no index file yet: says it is missing and what to do', () => {
    const s = setup({ 'notes/people/ada-quill.md': ada })
    const st = indexStatus(s.home)
    expect(st?.state).toBe('missing')
    expect(st?.detail).toMatch(/no name index/i)
  })
  test('an index of another format is named as such', () => {
    const s = setup({ 'notes/people/ada-quill.md': ada })
    const f = gazetteerPath(s.agent, process.env)
    mkdirSync(join(f, '..'), { recursive: true })
    writeFileSync(f, JSON.stringify({ version: 1, format: 2, notes: [{ p: 'x', t: 'x' }] }))
    expect(indexStatus(s.home)?.state).toBe('old-format')
  })
  test('an index with no notes in it is empty, not fine', () => {
    const s = setup({ 'notes/people/ada-quill.md': ada })
    const f = gazetteerPath(s.agent, process.env)
    mkdirSync(join(f, '..'), { recursive: true })
    writeFileSync(f, JSON.stringify({ version: 1, format: 3, notes: [], alias: {}, title: {}, surname: {}, given: {} }))
    expect(indexStatus(s.home)?.state).toBe('empty')
  })
  test('after a lookup built it: ok, with the note count', () => {
    const s = setup({ 'notes/people/ada-quill.md': ada })
    expect(lookupNotes(s.ctx, 'Ask Ada Quill', 'main')).toHaveLength(1)
    const st = indexStatus(s.home)
    expect(st?.state).toBe('ok')
    expect(st?.notes).toBe(1)
  })
  test('the doctor row: a warning while missing or empty, ok once built', () => {
    const s = setup({ 'notes/people/ada-quill.md': ada })
    expect(noteIndexCheck(s.home)?.level).toBe('warn')
    lookupNotes(s.ctx, 'Ask Ada Quill', 'main')
    const row = noteIndexCheck(s.home)
    expect(row?.level).toBe('ok')
    expect(row?.detail).toContain('1 note')
  })
  test('the doctor row is absent when memory is not set up', () => {
    expect(noteIndexCheck(setup({}, 'notes', false).home)).toBeUndefined()
  })
})

describe('the bridge says so once, and does not just return nothing', () => {
  test('folders that hold no listable note: a problem is recorded and ONE warning is logged across many lookups', () => {
    // the only note is private, so the index is empty; it is touched before each lookup so the index is rebuilt every time
    const s = setup({ 'notes/secret.md': '---\ntitle: Secret\nconfidential: true\n---\n\nx\n' })
    for (let i = 0; i < 4; i++) {
      const t = new Date(Date.now() + (i + 1) * 10_000)
      utimesSync(join(s.agent, 'notes/secret.md'), t, t)
      expect(lookupNotes(s.ctx, 'Ask Ada Quill', 'main')).toEqual([])
      s.advance(120_000)
    }
    expect(indexProblem(gazetteerPath(s.agent, process.env))).toMatch(/no note/)
    expect(s.warns).toHaveLength(1)
    expect(String(s.warns[0]?.[0])).toContain('name index')
  })
  test('the warning never carries the message text', () => {
    const s = setup({ 'notes/readme-only.txt': 'nothing here' })
    lookupNotes(s.ctx, 'Ask Ada Quill about the secret launch', 'main')
    expect(JSON.stringify(s.warns)).not.toContain('secret launch')
  })
  test('a working index records no problem and logs nothing', () => {
    const s = setup({ 'notes/people/ada-quill.md': ada })
    lookupNotes(s.ctx, 'Ask Ada Quill', 'main')
    expect(indexProblem(gazetteerPath(s.agent, process.env))).toBeNull()
    expect(s.warns).toHaveLength(0)
  })
})

describe('talos-app memory show names the index state', () => {
  test('says NOT USABLE while no index exists, and the note count once there is one', async () => {
    const { cmdMemory } = await import('../src/memory/cli.ts')
    const s = setup({ 'notes/people/ada-quill.md': ada })
    const show = async () => {
      const lines: string[] = []
      expect(await cmdMemory({ home: s.home } as never, ['show'], { out: (l) => lines.push(l), err() {} })).toBe(0)
      return lines.find((l) => l.startsWith('name index:'))
    }
    expect(await show()).toMatch(/NOT USABLE/)
    lookupNotes(s.ctx, 'Ask Ada Quill', 'main')
    expect(await show()).toBe('name index: 1 note can be brought up by name')
  })
})
