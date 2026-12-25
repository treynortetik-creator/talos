// scripts/gate.sh, the one gate every push goes through. The pre-push tests run it for real behind the hook; this one checks
// what it picks to run (`--plan`, which runs nothing) from the changed paths, in a temp repo, and that it refuses when it has
// nothing to measure the change against.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv, groupLimited } from './gate-test-env'

const here = dirname(fileURLToPath(import.meta.url))
vi.setConfig({ testTimeout: scaled(30_000), hookTimeout: scaled(30_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// nothing from a gate this may run inside (gate-test-env.ts): every spawn below starts from this one
const env = gateTestEnv({
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
})

function repo() {
  const T = mkdtempSync(join(tmpdir(), 'gate-'))
  dirs.push(T)
  const git = (...a: string[]) => {
    const r = spawnSync(...groupLimited(scaled(60_000) / 1000, ['git', ...a]), {
      cwd: T,
      env,
      encoding: 'utf8',
    })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const put = (f: string, t = 'x\n') => {
    mkdirSync(dirname(join(T, f)), { recursive: true })
    writeFileSync(join(T, f), t)
  }
  git('init', '-q', '-b', 'main')
  mkdirSync(join(T, 'scripts'))
  cpSync(join(here, 'gate.sh'), join(T, 'scripts/gate.sh'))
  cpSync(join(here, 'gate'), join(T, 'scripts/gate'), { recursive: true })
  cpSync(join(here, 'talos-machine.sh'), join(T, 'scripts/talos-machine.sh'))
  put('docs/a.md')
  put('apps/web/src/a.ts')
  put('apps/bridge/src/notify.ts')
  put('apps/bridge/test/notify.test.ts', "import { x } from '../src/notify.ts'\n")
  put('apps/bridge/test/other.test.ts', "import { y } from '../src/other.ts'\n")
  put('scripts/thing.sh')
  put('scripts/thing.test.ts', "const script = 'scripts/thing.sh'\n")
  for (const n of ['tmp-sweep', 'setup-docs-public', 'pane-strings']) put(`scripts/${n}.test.ts`, 'x\n') // the broker's pre-land tests: --checks-only runs them
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const commit = (files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) put(f, t)
    git('add', '-A')
    git('commit', '-qm', 'change')
  }
  // a hang fails in minutes, naming itself (groupLimited, gate-test-env.ts)
  const gate = (...a: string[]) =>
    spawnSync(...groupLimited(scaled(240_000) / 1000, ['bash', 'scripts/gate.sh', ...a]), {
      cwd: T,
      env,
      encoding: 'utf8',
    })
  const plan = (...a: string[]) => {
    const r = gate('--plan', '--base', base, ...a)
    expect(r.status, r.stderr).toBe(0)
    return r.stdout.trim().split('\n')
  }
  return { T, git, put, commit, gate, plan, base }
}

const CHECKS = ['typecheck', 'lint', 'notices', 'personal', 'retries', 'timing']

describe('gate.sh picks the suites from the changed paths', () => {
  it('every gate runs the four checks; a docs-only change runs no suite', () => {
    const r = repo()
    expect(r.plan()).toEqual(CHECKS)
    r.commit({ 'docs/a.md': 'more\n' })
    expect(r.plan()).toEqual(CHECKS)
  })

  it('a module in a Vitest project goes to vitest related, one path per line, spaces and all', () => {
    const r = repo()
    r.commit({ 'apps/web/src/b.ts': 'y\n', 'apps/web/src/with space.ts': 'y\n' })
    const whole = ['vitest-project', '\tprotocol', '\tweb'] // a web change also runs the web and protocol suites whole
    expect(r.plan()).toEqual([...CHECKS, 'vitest', '\tapps/web/src/b.ts', '\tapps/web/src/with space.ts', ...whole])
  })

  it('anything under apps/bridge/ but a changed test file runs the whole bridge suite: its tests reach a file through others', () => {
    for (const f of [
      'apps/bridge/src/notify.ts', // imported by name by one test
      'apps/bridge/src/adopt.ts', // imported by name by none (it is reached through other modules)
      'apps/bridge/test/helpers/harness.ts', // a test helper
      'apps/bridge/src/data/table.json',
      'apps/chronos/lib/chronos_api.py', // the bridge's schedule tests run Chronos
      'third_party/chronos/lib/chronos_api.py', // the old copy, while it is there
    ]) {
      const r = repo()
      r.commit({ [f]: 'changed\n' })
      expect(r.plan(), f).toEqual([...CHECKS, 'bun-all'])
    }
  })

  describe("--checks-only: the land broker's cheap checks, and the checks-only stamp", () => {
    const PRE_LAND = ['tmp-sweep', 'setup-docs-public', 'pane-strings']
    // a repo whose steps are stand-ins (pnpm: exits 0, logs its words, exits 1 when they hold $FAIL_ON), everything committed
    const checksRepo = () => {
      const r = repo()
      r.put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
      chmodSync(join(r.T, 'node_modules/.bin/biome'), 0o755)
      const bin = join(r.T, 'bin')
      mkdirSync(bin)
      writeFileSync(
        join(bin, 'pnpm'),
        '#!/bin/sh\necho "$*" >> "$0.log"\ncase "$*" in *"$FAIL_ON"*) exit 1 ;; esac\ncase "$*" in *typecheck*) [ -z "$COMMIT_DURING" ] || git commit --allow-empty -qm during ;; esac\nexit 0\n',
        { mode: 0o755 },
      )
      for (const f of ['check-no-personal.sh', 'check-token-shapes.sh', 'denylist.generic.txt', 'gate-inputs.txt'])
        cpSync(join(here, f), join(r.T, 'scripts', f))
      r.put('.gitignore', 'node_modules\nbin\n')
      for (const f of PRE_LAND) r.put(`scripts/${f}.test.ts`, "it('x', () => {})\n")
      r.commit({ 'docs/a.md': 'changed\n' })
      const run = (failOn = '@@none@@', commitDuring = '') =>
        spawnSync('bash', ['scripts/gate.sh', '--checks-only', '--base', r.base], {
          cwd: r.T,
          env: { ...env, PATH: `${bin}:${process.env.PATH}`, FAIL_ON: failOn, COMMIT_DURING: commitDuring },
          encoding: 'utf8',
        })
      const stampOf = (sha: string) => {
        try {
          return r.git('cat-file', '-p', `refs/checks-ok/${sha}`)
        } catch {
          return null
        }
      }
      const version = () =>
        spawnSync('bash', ['scripts/gate/checks-stamp.sh', 'version'], {
          cwd: r.T,
          env,
          encoding: 'utf8',
        }).stdout.trim()
      return { ...r, bin, run, stampOf, version }
    }

    // six whole gate runs: more than the default budget on a loaded machine
    it("runs the broker's three pre-land test files in one vitest run, and each one failing refuses", {
      timeout: scaled(120_000),
    }, () => {
      const r = checksRepo()
      const ok = r.run()
      expect(ok.status, ok.stderr).toBe(0)
      expect(readFileSync(join(r.bin, 'pnpm.log'), 'utf8')).toContain(
        `exec vitest run --project scripts ${PRE_LAND.map((f) => `scripts/${f}.test.ts`).join(' ')}\n`,
      )
      for (const f of PRE_LAND) {
        const bad = r.run(`${f}.test.ts`)
        expect(bad.status, f).toBe(1)
        expect(bad.stderr, f).toContain('REFUSED: pre-land failed')
      }
      // over the test-line limit: a warning by hand, a refusal when a push follows (GATE_TEST_LINES, set by the pushing scripts)
      cpSync(join(here, 'test-lines.sh'), join(r.T, 'scripts/test-lines.sh'))
      r.commit({ 'scripts/test-lines.txt': '0\n' })
      const over = r.run()
      expect(over.status, over.stderr).toBe(0)
      expect(over.stderr).toContain('gate: warning, test lines: this change makes')
      const pushing = spawnSync('bash', ['scripts/gate.sh', '--checks-only', '--base', r.base], {
        cwd: r.T,
        env: { ...env, PATH: `${r.bin}:${process.env.PATH}`, FAIL_ON: '@@none@@', GATE_TEST_LINES: 'refuse' },
        encoding: 'utf8',
      })
      expect(pushing.stderr).toContain('REFUSED: test lines failed')
    })

    it('a passed run on a clean tree writes a stamp for HEAD: its tip and the gate version; another tip has none', () => {
      const r = checksRepo()
      const first = r.git('rev-parse', 'HEAD')
      expect(r.stampOf(first)).toBeNull()
      const ok = r.run()
      expect(ok.status, ok.stderr).toBe(0)
      expect(r.stampOf(first)).toContain(`object ${first}\n`)
      expect(r.stampOf(first)).toContain(`checks-only PASS gate=${r.version()}`)
      expect(ok.stderr).toContain(`checks-only stamp for ${first.slice(0, 7)}`)
      // a later commit that never ran checks-only has no stamp; the one that did has its own, for its own tip
      r.commit({ 'docs/b.md': 'b\n' })
      const second = r.git('rev-parse', 'HEAD')
      expect(r.stampOf(second)).toBeNull()
      expect(r.run().status).toBe(0)
      expect(r.stampOf(second)).toContain(`object ${second}\n`)
      expect(r.stampOf(first)).toContain(`object ${first}\n`)
    })

    it('a base that is HEAD, HEAD by sha, or on another branch writes no stamp and says so; the checks still pass', () => {
      const r = checksRepo()
      const tip = r.git('rev-parse', 'HEAD')
      // a sibling commit (same parent as the branch's first change, never on it), made without touching the work tree
      const sideTip = r.git('commit-tree', `${r.base}^{tree}`, '-p', r.base, '-m', 'side')
      r.git('branch', 'side', sideTip)
      const withBase = (...args: string[]) =>
        spawnSync('bash', ['scripts/gate.sh', '--checks-only', ...args], {
          cwd: r.T,
          env: { ...env, PATH: `${r.bin}:${process.env.PATH}`, FAIL_ON: '@@none@@' },
          encoding: 'utf8',
        })
      for (const base of ['HEAD', tip, 'side', sideTip]) {
        const p = withBase('--base', base)
        expect(p.status, `${base}: ${p.stderr}`).toBe(0)
        expect(p.stderr, base).toContain('no READY stamp: the base is HEAD or not behind it')
        expect(r.stampOf(tip), base).toBeNull()
      }
      // a failing check still fails, stamp or not
      const failed = spawnSync('bash', ['scripts/gate.sh', '--checks-only', '--base', 'HEAD'], {
        cwd: r.T,
        env: { ...env, PATH: `${r.bin}:${process.env.PATH}`, FAIL_ON: 'typecheck' },
        encoding: 'utf8',
      })
      expect(failed.status).toBe(1)
    })

    it('a stamp names its gate: a changed gate.sh or gate-inputs.txt makes the next stamp another version', () => {
      const r = checksRepo()
      const before = r.version()
      r.run()
      const first = r.git('rev-parse', 'HEAD')
      r.commit({ 'scripts/gate.sh': `${readFileSync(join(r.T, 'scripts/gate.sh'), 'utf8')}# a newer gate\n` })
      const mid = r.version()
      r.commit({
        'scripts/gate-inputs.txt': `${readFileSync(join(r.T, 'scripts/gate-inputs.txt'), 'utf8')}^new-input$\n`,
      })
      const after = r.version()
      expect(new Set([before, mid, after]).size).toBe(3)
      expect(r.run().status).toBe(0)
      expect(r.stampOf(first)).toContain(`gate=${before}`) // the old stamp still says the old gate
      expect(r.stampOf(r.git('rev-parse', 'HEAD'))).toContain(`gate=${after}`)
    })

    it('a missing pre-land test file refuses (the broker runs it, so checks-only must), whether one or all three are gone', () => {
      const r = checksRepo()
      r.git('rm', '-q', 'scripts/pane-strings.test.ts')
      r.git('commit', '-qm', 'drop one')
      const one = r.run()
      expect(one.status).toBe(1)
      expect(one.stderr).toContain('REFUSED: pre-land: scripts/pane-strings.test.ts is missing')
      r.git('rm', '-q', 'scripts/tmp-sweep.test.ts', 'scripts/setup-docs-public.test.ts')
      r.git('commit', '-qm', 'drop the rest')
      const all = r.run()
      expect(all.status).toBe(1)
      expect(all.stderr).toContain('REFUSED: pre-land: scripts/tmp-sweep.test.ts is missing')
    })

    it('a commit made while the checks ran is not stamped: the stamp is for the state the steps began from', () => {
      const r = checksRepo()
      const start = r.git('rev-parse', 'HEAD')
      const p = r.run('@@none@@', '1')
      expect(p.status, p.stderr).toBe(0)
      expect(p.stderr).toContain('no checks-only stamp: the commit or the work tree changed while the checks ran')
      expect(r.stampOf(start)).toBeNull()
      expect(r.stampOf(r.git('rev-parse', 'HEAD'))).toBeNull()
    })

    it('no stamp from a run that failed, or from a tree that is not exactly the commit (a change, a stray file)', () => {
      const r = checksRepo()
      const tip = r.git('rev-parse', 'HEAD')
      expect(r.run('pane-strings.test.ts').status).toBe(1)
      expect(r.stampOf(tip)).toBeNull()
      writeFileSync(join(r.T, 'stray.txt'), 'x\n') // untracked and not ignored
      const stray = r.run()
      expect(stray.status, stray.stderr).toBe(0) // the checks pass; the stamp is what is withheld
      expect(stray.stderr).toContain('no checks-only stamp: the work tree is not exactly the commit')
      expect(r.stampOf(tip)).toBeNull()
      rmSync(join(r.T, 'stray.txt'))
      writeFileSync(join(r.T, 'docs/a.md'), 'edited, not committed\n')
      expect(r.run().status).toBe(0)
      expect(r.stampOf(tip)).toBeNull()
      writeFileSync(join(r.T, 'docs/a.md'), 'changed\n')
      expect(r.run().status).toBe(0)
      expect(r.stampOf(tip)).not.toBeNull()
    })
  })

  it('--full runs every Vitest project and the whole bridge suite, and no browser step (browser testing is ad-hoc live runs)', () => {
    const r = repo()
    expect(r.plan('--full')).toEqual([...CHECKS, 'vitest-all', 'bun-all'])
  })
})

describe('gate.sh refuses rather than guess', () => {
  it('with no origin/main and no --base it refuses, and says how to go on', () => {
    const r = repo()
    const p = r.gate('--plan')
    expect(p.status).toBe(1)
    expect(p.stderr).toContain('gate: REFUSED: no base')
    expect(p.stderr).toContain('--full')
  })
})
