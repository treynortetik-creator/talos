// scripts/gate.sh --light, the sdk pre-push gate: the checks, the related Vitest files, and now of the bridge tests the AFFECTED
// ones too (the changed test files, the ones that import a changed bridge file directly, the guards that read it: the fast gate's
// scan), plus a fixed small list of repo-sweep tests whenever apps/bridge/src changes. Never the whole bridge suite, never the
// heavy lock (the run side is in scripts/pre-push.test.ts). Every --plan here goes through the node second count too.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
})
