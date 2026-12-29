import { afterAll, beforeAll, beforeEach } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { forgetIndexState, gazetteerPath } from '../src/memory/reflex.ts'

export function memoryIndexFixture() {
  const KEYS = ['XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'HOME', 'TALOS_MEMORY_REFLEX_OFF']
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
    delete process.env.TALOS_MEMORY_REFLEX_OFF
  })
  afterAll(() => {
    for (const k of KEYS)
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    rmSync(tmp, { recursive: true, force: true })
  })
  beforeEach(() => forgetIndexState())

  return function setup(files: Record<string, string>, roots = [{ id: 'n', path: 'notes' }]) {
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
    const cfg = { memory_browser: true, threads: [] as never[], dev: { note_lookup: true } }
    const ctx = {
      config: { config: cfg },
      env: { home },
      clock: { now: () => 1_700_000_000_000 },
      log: { warn: () => {} },
    } as never
    return { agent, home, ctx, cfg, writeCfg, file: gazetteerPath(realpathSync(agent)) }
  }
}
