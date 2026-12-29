// gate-reads: apps/bridge/test/*.test.ts
// scripts/gate.sh --fast: the pre-push gate that CI backs up. Of the bridge tests it runs the changed ones, the ones whose own
// quoted relative paths name a changed bridge file (direct importers only), and the guards that read it; no browser, e2e or
// old-client step at all (browser tests are cut, 2026-12-11). Anything on the keep-out list, or anything the scan cannot follow, runs the full gate
// and says why. Every --plan here also goes through the node second count, which must agree or the gate refuses.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'

const here = dirname(fileURLToPath(import.meta.url))
vi.setConfig({ testTimeout: scaled(30_000), hookTimeout: scaled(30_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// the log of fallbacks (<cache>/logs/fast-fallbacks.tsv) goes to a folder of this file's own, never the real ~/.cache/talos-ci
const CACHE = mkdtempSync(join(tmpdir(), 'gate-fast-cache-'))
dirs.push(CACHE)

const env = gateTestEnv({
  TALOS_CI_CACHE: CACHE,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
})

function repo() {
  const T = mkdtempSync(join(tmpdir(), 'gate-fast-'))
  dirs.push(T)
  const git = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: T, env, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const put = (f: string, t = 'x\n') => {
    mkdirSync(dirname(join(T, f)), { recursive: true })
    writeFileSync(join(T, f), t)
  }
  git('init', '-q', '-b', 'main')
  mkdirSync(join(T, 'scripts'))
  for (const f of [
    'gate.sh',
    'gate-fast.sh',
    'talos-machine.sh',
    'gate-inputs.txt',
    'gate-fast-keepout.txt',
    'check-no-personal.sh',
    'check-token-shapes.sh',
    'denylist.generic.txt',
  ])
    cpSync(join(here, f), join(T, 'scripts', f))
  cpSync(join(here, 'gate'), join(T, 'scripts/gate'), { recursive: true })
  put('docs/protected-paths.txt', 'apps/bridge/src/keys.ts\napps/web/src/lib/sec\n')
  put('docs/a.md')
  put('e2e/playwright.config.ts', 'export default {}\n')
  put('apps/web/playwright.config.ts', 'export default {}\n')
  put('apps/web/test/threads/threads.spec.ts') // the smoke set
  put('apps/web/src/a.ts')
  // the bridge: a -> b, and tests that import each in the ways bridge tests do
  put('apps/bridge/src/a.ts', "export { b } from './b.ts'\n")
  put('apps/bridge/src/b.ts', 'export const b = 1\n')
  put('apps/bridge/src/c.ts', 'export const c = 1\n')
  put('apps/bridge/src/data/table.json', '{}\n')
  put('apps/bridge/src/handshake.ts', 'export const h = 1\n')
  put('apps/bridge/src/platform.ts', 'export const p = 1\n')
  put('apps/bridge/test/preload.ts', "import { p } from '../src/platform.ts'\n")
  put('apps/bridge/test/a.test.ts', "import { b } from '../src/a.ts'\n")
  put('apps/bridge/test/b.test.ts', "import { b } from '../src/b.ts'\n")
  put('apps/bridge/test/dyn.test.ts', "it('x', async () => { const { c } = await import('../src/c.ts') })\n")
  put('apps/bridge/test/deep/spawn.test.ts', "const s = resolve(import.meta.dir, '../../src/c.ts')\n")
  put('apps/bridge/test/near.test.ts', "import { x } from '../src/cc.ts'\nconst s = 'c.ts'\n") // names c.ts, not ../src/c.ts
  put('apps/bridge/test/helpers.ts', "import { a } from '../src/a.ts'\n")
  put('apps/bridge/test/uses-helpers.test.ts', "import { h } from './helpers.ts'\n")
  put('apps/web/test/guard.test.tsx', '// gate-reads: apps/web/src/*.css\nconst all = 1\n')
  put('apps/bridge/test/guard-reader.test.ts', '// gate-reads: apps/bridge/src/c.ts\nconst all = 1\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const commit = (files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) put(f, t)
    git('add', '-A')
    git('commit', '-qm', 'change')
  }
  const plan = (...a: string[]) => {
    const r = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', base, ...a], { cwd: T, env, encoding: 'utf8' })
    expect(r.stderr).not.toContain('plan-check:') // the second count agreed
    expect(r.status, r.stderr).toBe(0)
    return { lines: r.stdout.trim().split('\n'), err: r.stderr }
  }
  return { T, git, put, commit, plan, base }
}

describe('gate.sh --fast falls back to the full gate, and says why', () => {
  it("the lists are the base's: a change that empties the keep-out list is still kept out by it", () => {
    const r = repo()
    // (a change to the list is a gate input too: here the protocol file sorts first, so its own reason is the one given)
    r.commit({ 'packages/protocol/src/frames.ts': 'x\n', 'scripts/gate-fast-keepout.txt': '# none\n' })
    expect(r.plan('--fast').lines[0]).toBe(
      'full-gate: packages/protocol/src/frames.ts is on the keep-out list (scripts/gate-fast-keepout.txt)',
    )
  })
})

describe("gate.sh --fast: the personal-data scan reads this change only, its files and its commits' messages", () => {
  // a value the generic list flags, built at run time so this file holds nothing the scan would flag
  const HIT = ['/Us', 'ers/', 'jordan'].join('')
  /** A repo whose gate gets past its stand-ins, with a flagged value already in the base (docs/old.md). */
  const setup = () => {
    const r = repo()
    r.put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
    chmodSync(join(r.T, 'node_modules/.bin/biome'), 0o755)
    const bin = join(r.T, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    r.commit({ '.gitignore': 'node_modules\nbin\n', 'docs/old.md': `see ${HIT}/notes\n` })
    const base = r.git('rev-parse', 'HEAD')
    const run = (e: Record<string, string>, ...a: string[]) =>
      spawnSync('bash', ['scripts/gate.sh', '--base', base, ...a], {
        cwd: r.T,
        env: { ...env, PATH: `${bin}:${process.env.PATH}`, ...e },
        encoding: 'utf8',
      })
    return { ...r, run, bin, base }
  }

  it("a hit in the change's own file refuses, and so does one in an older commit's message, not the tip's alone", () => {
    const file = setup()
    file.commit({ 'docs/a.md': `new ${HIT}/x\n` })
    const f = file.run({}, '--fast')
    expect(f.status).toBe(1)
    expect(f.stderr).toContain('gate: REFUSED: personal (this change only')
    expect(f.stderr).toContain('docs/a.md:1')
    expect(f.stderr).not.toContain(HIT)
    const msg = setup()
    msg.put('docs/a.md', 'clean\n')
    msg.git('add', '-A')
    msg.git('commit', '-qm', `notes from ${HIT}/x`)
    msg.commit({ 'docs/b.md': 'clean too\n' })
    const m = msg.run({}, '--fast')
    expect(m.status).toBe(1)
    expect(m.stderr).toContain('gate: REFUSED: personal (this change only')
  })
})
