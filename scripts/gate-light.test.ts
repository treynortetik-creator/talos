// scripts/gate.sh --light, the sdk pre-push gate: the checks, the related Vitest files, and now of the bridge tests the AFFECTED
// ones too (the changed test files, the ones that import a changed bridge file directly, the guards that read it: the fast gate's
// scan), plus a fixed small list of repo-sweep tests whenever apps/bridge/src changes. Never the whole bridge suite, never the
// heavy lock (the run side is in scripts/pre-push.test.ts). Every --plan here goes through the node second count too.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const CACHE = mkdtempSync(join(tmpdir(), 'gate-light-cache-'))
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

const CHECKS = ['typecheck', 'lint', 'notices', 'personal', 'size', 'retries', 'timing']
// the repo sweeps gate.sh adds when bridge source changes (LIGHT_SWEEP_TESTS), as the plan prints them: sorted
const SWEEP = [
  'apps/bridge/test/owner-words.test.ts',
  'apps/bridge/test/real-file.test.ts',
  'apps/bridge/test/sqlite-test-seam.test.ts',
  'apps/bridge/test/test-bridge-spawn.test.ts',
  'apps/bridge/test/worker-lifecycle/boundary.test.ts',
]
const tab = (l: string[]) => l.map((f) => `\t${f}`)

function repo() {
  const T = mkdtempSync(join(tmpdir(), 'gate-light-'))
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
  for (const f of ['gate.sh', 'gate-fast.sh', 'talos-machine.sh', 'gate-inputs.txt', 'gate-fast-keepout.txt'])
    cpSync(join(here, f), join(T, 'scripts', f))
  cpSync(join(here, 'gate'), join(T, 'scripts/gate'), { recursive: true })
  put('docs/protected-paths.txt', 'apps/bridge/src/keys.ts\n')
  put('docs/a.md')
  put('apps/web/src/a.ts')
  put('packages/protocol/src/p.ts')
  put('apps/bridge/src/a.ts', 'export const a = 1\n')
  put('apps/bridge/src/b.ts', 'export const b = 1\n')
  put('apps/bridge/src/data/table.json', '{}\n')
  put('apps/bridge/test/a.test.ts', "import { a } from '../src/a.ts'\n")
  put('apps/bridge/test/other.test.ts', "import { y } from '../src/other.ts'\n")
  for (const f of SWEEP) put(f, 'x\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const commit = (files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) put(f, t)
    git('add', '-A')
    git('commit', '-qm', 'change')
  }
  const plan = (...a: string[]) => {
    const r = spawnSync('bash', ['scripts/gate.sh', '--plan', '--light', '--base', base, ...a], {
      cwd: T,
      env,
      encoding: 'utf8',
    })
    expect(r.stderr).not.toContain('plan-check:') // the second count agreed
    expect(r.status, r.stderr).toBe(0)
    return { lines: r.stdout.trim().split('\n'), err: r.stderr }
  }
  return { T, git, put, commit, plan }
}

describe('gate.sh --light: the affected bridge tests', () => {
  it('a bridge source change plans the tests that import it directly (and the sweep), not the whole suite', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/a.ts': 'export const a = 2\n' })
    expect(r.plan().lines).toEqual([...CHECKS, 'bun', '\tapps/bridge/test/a.test.ts', ...tab(SWEEP)])
  })

  it('a changed bridge test runs itself and brings no sweep', () => {
    const r = repo()
    r.commit({ 'apps/bridge/test/other.test.ts': 'changed\n' })
    expect(r.plan().lines).toEqual([...CHECKS, 'bun', '\tapps/bridge/test/other.test.ts'])
  })

  it('the sweep comes only with a change under apps/bridge/src', () => {
    for (const f of ['apps/web/src/a.ts', 'docs/a.md', 'apps/bridge/test/other.test.ts']) {
      const r = repo()
      r.commit({ [f]: 'changed\n' })
      const p = r.plan().lines
      for (const s of SWEEP) expect(p, f).not.toContain(`\t${s}`)
    }
    const r = repo()
    r.commit({ 'apps/bridge/src/b.ts': 'export const b = 2\n' }) // no test imports it: the sweep alone
    expect(r.plan().lines).toEqual([...CHECKS, 'bun', ...tab(SWEEP)])
  })

  it('a changed sweep file is listed once', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/b.ts': 'export const b = 2\n', [SWEEP[0] as string]: 'changed\n' })
    const p = r.plan().lines
    expect(p.filter((l) => l === `\t${SWEEP[0]}`)).toHaveLength(1)
  })

  it('a change whose plan is the whole bridge suite never plans it: the affected files, or nothing and a line saying so', () => {
    const fallbacks: Record<string, string>[] = [
      { 'packages/protocol/src/p.ts': 'changed\n' }, // read by path: the full gate
      { 'apps/bridge/src/data/table.json': '[]\n' }, // data no import names
      { 'apps/bridge/src/keys.ts': 'export const k = 1\n' }, // a protected path
    ]
    for (const files of fallbacks) {
      const r = repo()
      r.commit(files)
      const { lines, err } = r.plan()
      expect(lines, JSON.stringify(files)).not.toContain('bun-all')
      expect(err, JSON.stringify(files)).toContain('light gate: the whole bridge suite is planned for this change')
      expect(err).toContain('Gate B')
    }
    const protocol = repo()
    protocol.commit({ 'packages/protocol/src/p.ts': 'changed\n' })
    expect(protocol.plan().lines).toEqual([...CHECKS, 'vitest', '\tpackages/protocol/src/p.ts']) // no bridge file affected: no bun step
  })

  it('a deleted bridge source file never plans the whole suite either', () => {
    const r = repo()
    r.git('rm', '-q', 'apps/bridge/src/a.ts')
    r.git('commit', '-qm', 'rm')
    const { lines, err } = r.plan()
    expect(lines).not.toContain('bun-all')
    expect(err).toContain('Gate B')
    expect(lines).toEqual([...CHECKS, 'bun', ...tab(SWEEP)])
  })

  it('a sweep file that is gone from the tree is left out with a line, never handed to bun', () => {
    const r = repo()
    r.git('rm', '-q', SWEEP[0] as string)
    r.git('commit', '-qm', 'rm')
    const base = r.git('rev-parse', 'HEAD')
    r.commit({ 'apps/bridge/src/b.ts': 'export const b = 2\n' })
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--light', '--base', base], {
      cwd: r.T,
      env,
      encoding: 'utf8',
    })
    expect(p.status, p.stderr).toBe(0)
    expect(p.stdout).not.toContain(SWEEP[0] as string)
    expect(p.stderr).toContain(`${SWEEP[0]} is missing`)
  })

  it('the planned gate is as before: a bridge source change is the whole bridge suite', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/a.ts': 'export const a = 2\n' })
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', r.git('rev-parse', 'HEAD~1')], {
      cwd: r.T,
      env,
      encoding: 'utf8',
    })
    expect(p.stdout.trim().split('\n')).toEqual([...CHECKS, 'bun-all'])
  })
})

describe('gate.sh: the sweep list', () => {
  it('names real files of the bridge, in one named array', () => {
    const gate = readFileSync(join(here, 'gate.sh'), 'utf8')
    const m = /^ *LIGHT_SWEEP_TESTS=\(([^)]*)\)/m.exec(gate)
    expect(m).not.toBeNull()
    const listed = (m?.[1] ?? '').split(/\s+/).filter(Boolean).sort()
    expect(listed).toEqual(SWEEP.map((f) => f.replace('apps/bridge/', '')).sort())
    for (const f of SWEEP) expect(existsSync(join(here, '..', f)), f).toBe(true)
  })
})

describe('gate.sh --light: the scan giving up, and the second count', () => {
  const gaveUp = 'the import scan gave up ('

  it('a gate input beside a bridge module: only the changed bridge tests and the sweep run, and the line says why', () => {
    const r = repo()
    r.commit({
      'scripts/thing.sh': 'changed\n', // a gate input: the scan gives up
      'apps/bridge/src/a.ts': 'export const a = 2\n',
      'apps/bridge/test/other.test.ts': 'changed\n',
    })
    const { lines, err } = r.plan()
    expect(lines).not.toContain('bun-all')
    expect(lines).not.toContain('\tapps/bridge/test/a.test.ts') // the importer is not scanned for
    expect(lines.slice(lines.indexOf('bun'))).toEqual(['bun', '\tapps/bridge/test/other.test.ts', ...tab(SWEEP)])
    expect(err).toContain(`${gaveUp}scripts/thing.sh is a gate input`)
    expect(err).toContain('only the changed bridge test files run here')
  })

  it('a deleted bridge file beside a modified module: the scan gives up, the line says the file is deleted', () => {
    const r = repo()
    r.git('rm', '-q', 'apps/bridge/src/b.ts')
    r.commit({ 'apps/bridge/src/a.ts': 'export const a = 2\n' })
    const { lines, err } = r.plan()
    expect(lines).toEqual([...CHECKS, 'bun', ...tab(SWEEP)])
    expect(err).toContain(`${gaveUp}apps/bridge/src/b.ts is deleted`)
  })

  it('a change with no bridge test to run says so in its own words, whether the scan gave up or found nobody', () => {
    const gone = repo()
    gone.commit({ 'packages/protocol/src/p.ts': 'changed\n' })
    expect(gone.plan().err).toContain(`${gaveUp}`)
    expect(gone.plan().err).toContain('no changed bridge test file, so no bridge test runs here')
    const none = repo()
    none.commit({ 'apps/bridge/src/b.ts': 'export const b = 2\n' }) // scanned, and no test imports it
    const err = none.plan().err
    expect(err).not.toContain(gaveUp)
    expect(err).toContain('no bridge test file is affected')
    const some = repo()
    some.commit({ 'apps/bridge/src/a.ts': 'export const a = 2\n' })
    expect(some.plan().err).toContain('only its 1 affected bridge test files run here')
  })

  it('the node second count checks the light plan: it is asked the fast question, and a --plan prints no fast line', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/a.ts': 'export const a = 2\n' })
    const bin = join(r.T, '.fakebin')
    mkdirSync(bin)
    const log = join(r.T, 'node-args.log')
    const wrap = join(bin, 'node')
    writeFileSync(wrap, `#!/bin/sh\necho "$@" >> '${log}'\nexec '${process.execPath}' "$@"\n`)
    chmodSync(wrap, 0o755)
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--light', '--base', r.git('rev-parse', 'HEAD~1')], {
      cwd: r.T,
      env: { ...env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf8',
    })
    expect(p.status, p.stderr).toBe(0)
    const asked = readFileSync(log, 'utf8')
    expect(asked).toMatch(/ -- [0-9a-f]{40} 1$/m) // argv[2] = 1: the fast rules are second-counted, as for --fast
    expect(p.stdout).not.toMatch(/^(fast|full-gate)/m)
    expect(p.stderr).not.toContain('fast gate:')
  })
})
