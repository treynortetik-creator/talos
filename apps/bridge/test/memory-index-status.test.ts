// Issue 2057, step 5: no silent empty result. Memory folders are set in Talos but there is no usable name index: `talos-app memory show`
// and the doctor say so (the app's Settings has no slot for it yet), and the bridge logs it once. Invented names only.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
