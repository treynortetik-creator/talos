// scripts/gate.sh, the one gate every push goes through. The pre-push tests run it for real behind the hook; this one checks
// what it picks to run (`--plan`, which runs nothing) from the changed paths, in a temp repo, and that it refuses when it has
// nothing to measure the change against.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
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

const CHECKS = ['typecheck', 'lint', 'notices', 'personal', 'size', 'retries', 'timing']

describe('gate.sh picks the suites from the changed paths', () => {
  it('every gate runs the four checks; a docs-only change runs no suite', () => {
    const r = repo()
    expect(r.plan()).toEqual(CHECKS)
    r.commit({ 'docs/a.md': 'more\n' })
    expect(r.plan()).toEqual(CHECKS)
  })

  it('a change under apps/nyx adds a nyx typecheck step right after typecheck (nyx is outside pnpm typecheck); a docs-only nyx change and other paths do not', () => {
    const r = repo()
    r.commit({ 'apps/nyx/src/a.ts': 'y\n' })
    const p = r.plan()
    expect(p.slice(0, 2)).toEqual(['typecheck', 'nyx-typecheck'])
    expect(p.filter((l) => l === 'nyx-typecheck')).toHaveLength(1)
    const q = repo()
    q.commit({ 'apps/nyx/README.md': 'y\n', 'apps/web/src/b.ts': 'y\n' })
    expect(q.plan()).not.toContain('nyx-typecheck')
  })

  it('--full always typechecks nyx (no changed list to read) where apps/nyx exists, and plans no step where it does not', () => {
    const r = repo()
    expect(r.plan('--full')).not.toContain('nyx-typecheck')
    r.commit({ 'apps/nyx/package.json': '{}\n' })
    expect(r.plan('--full').slice(0, 2)).toEqual(['typecheck', 'nyx-typecheck'])
  })

  it('a module in a Vitest project goes to vitest related, one path per line, spaces and all', () => {
    const r = repo()
    r.commit({ 'apps/web/src/b.ts': 'y\n', 'apps/web/src/with space.ts': 'y\n' })
    expect(r.plan()).toEqual([...CHECKS, 'vitest', '\tapps/web/src/b.ts', '\tapps/web/src/with space.ts'])
  })

  it('anything under apps/bridge/ but a changed test file runs the whole bridge suite: its tests reach a file through others', () => {
    for (const f of [
      'apps/bridge/src/notify.ts', // imported by name by one test
      'apps/bridge/src/adopt.ts', // imported by name by none (it is reached through other modules)
      'apps/bridge/test/helpers/harness.ts', // a test helper
      'apps/bridge/src/data/table.json',
    ]) {
      const r = repo()
      r.commit({ [f]: 'changed\n' })
      expect(r.plan(), f).toEqual([...CHECKS, 'bun-all'])
    }
  })

  it('a deleted bridge file, or a deleted bridge test, runs the whole bridge suite', () => {
    for (const f of ['apps/bridge/src/notify.ts', 'apps/bridge/test/other.test.ts']) {
      const r = repo()
      r.git('rm', '-q', f)
      r.git('commit', '-qm', 'rm')
      expect(r.plan(), f).toEqual([...CHECKS, 'bun-all'])
    }
  })

  it('a fixture the bridge tests read (the Mac app fixtures, examples, the protocol fixtures) runs the whole bridge suite', () => {
    for (const f of [
      'apps/desktop/Tests/Fixtures/config/config.json',
      'examples/config.default.json',
      'packages/protocol/fixtures/frame.json',
    ]) {
      const r = repo()
      r.commit({ [f]: 'changed\n' })
      expect(r.plan(), f).toEqual([...CHECKS, 'bun-all'])
    }
  })

  it('what else the bridge tests read outside apps/bridge runs the whole bridge suite too, a deletion included', () => {
    for (const f of [
      'plugins/talos-app-mod/hooks/lib/x.ts',
      'packages/testkit/fixtures/a.json',
      'packages/protocol/test/support/h.ts',
      'apps/desktop/Resources/tmux.conf',
      'apps/desktop/Sources/TalosSupervisor/X.swift',
      'third_party/chronos/cli.ts',
      'docs/SETUP.md',
    ]) {
      const r = repo()
      r.commit({ [f]: 'changed\n' })
      expect(r.plan(), f).toContain('bun-all')
    }
    const del = repo()
    del.commit({ 'examples/a.json': 'x\n', 'packages/protocol/src/p.ts': 'x\n' })
    const base = del.git('rev-parse', 'HEAD')
    del.git('rm', '-q', 'examples/a.json', 'packages/protocol/src/p.ts')
    del.git('commit', '-qm', 'rm')
    const p = del.gate('--plan', '--base', base)
    expect(p.stdout.trim().split('\n')).toEqual([...CHECKS, 'bun-all'])
  })

  it('a nested bridge test runs itself; deleted, it runs the whole suite', () => {
    const r = repo()
    r.commit({ 'apps/bridge/test/sub/x.test.ts': 'x\n', 'apps/bridge/src/enroll-cli.ts': 'x\n' })
    const base = r.git('rev-parse', 'HEAD')
    r.commit({ 'apps/bridge/test/sub/x.test.ts': 'changed\n' })
    const one = r.gate('--plan', '--base', base)
    expect(one.stdout.trim().split('\n')).toEqual([...CHECKS, 'bun', '\tapps/bridge/test/sub/x.test.ts'])
    const base2 = r.git('rev-parse', 'HEAD')
    r.git('rm', '-q', 'apps/bridge/test/sub/x.test.ts', 'apps/bridge/src/enroll-cli.ts')
    r.git('commit', '-qm', 'rm')
    const gone = r.gate('--plan', '--base', base2).stdout.trim().split('\n')
    expect(gone).toContain('bun-all')
    expect(gone.some((l) => /spec|e2e/.test(l))).toBe(false) // no browser spec is planned for a deleted pairing file
  })

  it('a changed bridge test runs itself only', () => {
    const r = repo()
    r.commit({ 'apps/bridge/test/other.test.ts': 'changed\n' })
    expect(r.plan()).toEqual([...CHECKS, 'bun', '\tapps/bridge/test/other.test.ts'])
  })

  it('on 4 cores or fewer, a whole bridge suite says how long it takes there and how to hand off', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/notify.ts': 'changed\n' })
    const at = (cores: string, extra: Record<string, string> = {}, ...a: string[]) =>
      spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', r.base, ...a], {
        cwd: r.T,
        env: { ...env, TALOS_MACHINE: 'hestia', GATE_CORES: cores, ...extra },
        encoding: 'utf8',
      }).stderr
    expect(at('2')).toContain('the whole bridge suite runs for this change: about 30 minutes or more on 2 cores')
    expect(at('2')).toContain(
      'git push origin HEAD:refs/heads/handoff/hestia/<name>, then a machine with the private list runs scripts/gate.sh --push --from origin/handoff/hestia/<name>',
    )
    expect(at('4')).toContain('about 15 minutes or more on 4 cores')
    for (const quiet of [at('8'), at('0'), at('abc'), at('-3'), at('2', { GATE_LANDING_HANDOFF: '1' })])
      expect(quiet).not.toContain('the whole bridge suite runs')
    const words = repo()
    words.commit({ 'docs/a.md': 'changed\n' })
    const w = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', words.base], {
      cwd: words.T,
      env: { ...env, GATE_CORES: '2' },
      encoding: 'utf8',
    })
    expect(w.stderr).not.toContain('the whole bridge suite runs') // no bridge suite planned
  })

  it('the handoff hint names the branch after TALOS_MACHINE only, a fleet name; never the host name', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/notify.ts': 'changed\n' })
    const hint = (machine: string) =>
      spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', r.base], {
        cwd: r.T,
        env: { ...env, TALOS_MACHINE: machine, GATE_CORES: '2' },
        encoding: 'utf8',
      }).stderr
    expect(hint('cyclops')).toContain('refs/heads/handoff/cyclops/<name>')
    for (const bad of ['', 'Someones-Air', 'cyclops lemnos', 'Cyclops']) {
      const out = hint(bad)
      expect(out, bad).not.toContain('refs/heads/handoff/')
      expect(out, bad).toContain('set TALOS_MACHINE to this machine')
    }
    expect(hint('Someones-Air')).not.toContain('Someones-Air') // the value (maybe a host name) is never repeated
  })

  it('the time factor counts performance cores where the machine has them (an 8-core M1 Air has 4)', () => {
    const r = repo()
    const bin = join(r.T, 'fakebin')
    mkdirSync(bin)
    const factor = (sysctl: string | null, all = 8) => {
      const s = join(bin, 'sysctl')
      if (sysctl === null)
        writeFileSync(s, '#!/bin/sh\nexit 1\n') // no performance levels (Linux, an Intel Mac)
      else writeFileSync(s, `#!/bin/sh\n[ "$2" = hw.perflevel0.physicalcpu ] && echo ${sysctl} && exit 0\nexit 1\n`)
      chmodSync(s, 0o755)
      const n = join(bin, 'nproc')
      writeFileSync(n, `#!/bin/sh\necho ${all}\n`)
      chmodSync(n, 0o755)
      const e: Record<string, string | undefined> = { ...env, PATH: `${bin}:${env.PATH}` }
      delete e.GATE_CORES
      delete e.TALOS_TEST_TIME_FACTOR
      e.GATE_LOAD = '0' // an idle machine: the real load never enters a test
      const out = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', r.base], {
        cwd: r.T,
        env: e,
        encoding: 'utf8',
      })
      return /time factor: (\d+)/.exec(out.stderr)?.[1]
    }
    expect(factor('4')).toBe('3') // 4 performance cores: the small-machine factor
    expect(factor('4', 10)).toBe('1') // a base M5: 4 performance cores beside 6 efficiency ones, 10 in all: a fast machine
    expect(factor('12')).toBe('1') // a big Mac keeps factor 1
    expect(factor(null)).toBe('1') // no performance levels: nproc's 8
  })

  // The factor follows the load measured at the start (scripts/talos-machine.sh, talos_time_factor): max(core floor, clamp(n, 1,
  // 4)), n being ceil(load / cores), and at least 2 once load / cores passes 0.5; the load is the larger of the 1- and 5-minute
  // averages. The suites' run inside the heavy lock samples again and takes the higher of the two. GATE_LOAD stands in for the
  // reading: no test loads the machine.
  describe('the time factor follows the load', () => {
    let made: ReturnType<typeof repo> | undefined
    const rr = () => (made ??= repo())
    // inLock: as the suites' run inside the heavy lock, with what the run outside exported (source: TALOS_TIME_FACTOR_SOURCE)
    const plan = (cores: number, load: string | undefined, set?: string, inLock?: { source?: string }) => {
      const e: Record<string, string | undefined> = { ...env, GATE_CORES: String(cores) }
      if (load === undefined) delete e.GATE_LOAD
      else e.GATE_LOAD = load
      delete e.TALOS_TEST_TIME_FACTOR
      if (set !== undefined) e.TALOS_TEST_TIME_FACTOR = set
      if (inLock?.source !== undefined) e.TALOS_TIME_FACTOR_SOURCE = inLock.source
      const lockArg = inLock ? ['--in-heavy-lock'] : []
      const out = spawnSync('bash', ['scripts/gate.sh', ...lockArg, '--plan', '--base', rr().base], {
        cwd: rr().T,
        env: e,
        encoding: 'utf8',
      })
      return { factor: /time factor: ([0-9.]+) /.exec(out.stderr)?.[1], err: out.stderr }
    }
    it.each([
      // [cores, load, factor, why]
      [18, '0', '1', 'idle'],
      [18, '9', '1', 'exactly half a process per core'],
      [18, '9.01', '2', 'just over half a process per core: x2'],
      [18, '17.9', '2', 'under one per core, over half'],
      [18, '18', '2', 'exactly one per core'],
      [8, '4.01', '2', '8 cores just over half'],
      [18, '9 9.5', '2', 'the larger figure passes half'],
      [18, '18.1', '2', 'just over one per core'],
      [18, '36', '2', 'two per core'],
      [18, '40', '3', 'the 11-25 loads on this Mac (40 to 140) at 18 cores'],
      [18, '72', '4', 'four per core'],
      [18, '140', '4', 'capped at 4'],
      [18, '5 40', '3', 'a quiet minute inside a loaded five: the larger counts'],
      [18, '40 5', '3', 'a loaded minute: the larger counts'],
      [4, '0', '3', 'the core floor alone, 4 cores'],
      [2, '1', '3', 'the core floor, 2 cores: never lower than before'],
      [4, '12', '3', 'at the floor already'],
      [4, '13', '4', 'above the floor'],
      [4, '400', '4', 'capped at 4 even on a small machine'],
      [8, '0', '1', '8 cores idle: as before'],
    ])('%i cores, load %s: factor %s (%s)', (cores, load, want) => {
      const p = plan(cores, load)
      expect(p.factor, p.err).toBe(want)
    })
    it('the load unreadable (no number): the core floor alone, said so', () => {
      for (const bad of ['abc', '{ }', '-', '1,5']) {
        const wide = plan(18, bad)
        expect(wide.factor, bad).toBe('1')
        expect(wide.err).toContain('load unreadable')
        expect(plan(4, bad).factor, bad).toBe('3')
      }
    })
    it('an explicit TALOS_TEST_TIME_FACTOR wins, higher or lower, whatever the load', () => {
      const low = plan(2, '500', '1')
      expect(low.factor).toBe('1')
      expect(low.err).toContain('already set')
      expect(plan(18, '0', '5').factor).toBe('5')
    })
    it('inside the heavy lock, a factor the gate worked out is sampled again: a higher load raises it, both named', () => {
      const p = plan(18, '40', '1', { source: 'gate' })
      expect(p.factor, p.err).toBe('3')
      expect(p.err).toContain('load 40 on 18 cores')
      expect(p.err).toContain('sampled again in the heavy lock (was 1 at the start): x3')
    })
    it('inside the heavy lock, a lower load never lowers the factor the gate worked out at the start', () => {
      const p = plan(18, '0', '2', { source: 'gate' })
      expect(p.factor, p.err).toBe('2')
      expect(p.err).toContain('(was 2 at the start): x2')
    })
    it('inside the heavy lock, a TALOS_TEST_TIME_FACTOR set by hand (no gate mark) still wins unchanged', () => {
      const p = plan(18, '500', '1', {})
      expect(p.factor, p.err).toBe('1')
      expect(p.err).toContain('already set')
      const other = plan(18, '500', '1', { source: 'ci' }) // only the gate's own mark counts
      expect(other.factor, other.err).toBe('1')
    })
    it('the run outside hands its own factor to the run inside the heavy lock, and to nothing else (no test, no CI record)', () => {
      const r = repo()
      for (const f of ['check-no-personal.sh', 'check-token-shapes.sh', 'denylist.generic.txt'])
        cpSync(join(here, f), join(r.T, 'scripts', f))
      r.put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
      chmodSync(join(r.T, 'node_modules/.bin/biome'), 0o755)
      const bin = join(r.T, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      // the suites' bun: says whether the mark reached it
      writeFileSync(
        join(bin, 'bun'),
        '#!/bin/sh\ncase "$1" in --version) echo 1.4.4 ;; -e) echo 3.99.1 ;; *) echo "suites-mark=${TALOS_TIME_FACTOR_SOURCE-none}" >> "$0.log" ;; esac\nexit 0\n',
        { mode: 0o755 },
      )
      // the lock: says whether the mark reached it, then runs the command it was given, as the real one does once it holds a slot
      r.put(
        'scripts/heavy-lock.sh',
        'echo "lock-mark=${TALOS_TIME_FACTOR_SOURCE-none}" >> "$(dirname "$0")/../lock.log"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
      )
      r.commit({ '.gitignore': 'node_modules\nbin\nlock.log\ncache\n' })
      const base = r.git('rev-parse', 'HEAD')
      r.commit({ 'apps/bridge/src/notify.ts': 'export const n = 2\n' }) // the whole bridge suite, under the lock
      const sha = r.git('rev-parse', 'HEAD')
      const cache = join(r.T, 'cache')
      const run = (set?: string, strayMark?: string) => {
        rmSync(join(bin, 'bun.log'), { force: true })
        rmSync(join(r.T, 'lock.log'), { force: true })
        const e: Record<string, string | undefined> = {
          ...env,
          PATH: `${bin}:${env.PATH}`,
          GATE_CORES: '18',
          GATE_LOAD: '0',
          TALOS_CI_CACHE: cache,
        }
        if (set !== undefined) e.TALOS_TEST_TIME_FACTOR = set
        if (strayMark !== undefined) e.TALOS_TIME_FACTOR_SOURCE = strayMark
        const out = spawnSync(...groupLimited(scaled(240_000) / 1000, ['bash', 'scripts/gate.sh', '--base', base]), {
          cwd: r.T,
          env: e,
          encoding: 'utf8',
        })
        expect(out.status, out.stderr).toBe(0)
        return {
          err: out.stderr,
          lock: readFileSync(join(r.T, 'lock.log'), 'utf8'),
          suites: readFileSync(join(bin, 'bun.log'), 'utf8'),
          record: readFileSync(join(cache, 'gate-results', sha, 'bun-all'), 'utf8'),
        }
      }
      const own = run()
      expect(own.err).toContain('sampled again in the heavy lock (was 1 at the start): x1') // the mark arrived inside
      expect(own.lock).toBe('lock-mark=none\n') // given to the inner command only, not to the lock
      expect(own.suites).toBe('suites-mark=none\n')
      expect(own.record).toContain('env.TALOS_TEST_TIME_FACTOR=')
      expect(own.record).not.toContain('TALOS_TIME_FACTOR_SOURCE')
      const byHand = run('1')
      expect(byHand.err).not.toContain('sampled again')
      expect(byHand.err).toContain('TALOS_TEST_TIME_FACTOR was already set')
      expect(byHand.suites).toBe('suites-mark=none\n')
      // a mark inherited from somewhere else is dropped: a factor set by hand is never sampled again under it
      const stray = run('1', 'gate')
      expect(stray.err).not.toContain('sampled again')
      expect(stray.err).toContain('TALOS_TEST_TIME_FACTOR was already set')
      expect(stray.lock).toBe('lock-mark=none\n')
      expect(stray.suites).toBe('suites-mark=none\n')
      expect(stray.record).not.toContain('TALOS_TIME_FACTOR_SOURCE')
    })
    it('a TALOS_RACE_DENSE inherited by the gate reaches no suite and no CI record (only the nightly lane sets it, jobs-check.sh)', () => {
      const r = repo()
      for (const f of ['check-no-personal.sh', 'check-token-shapes.sh', 'denylist.generic.txt'])
        cpSync(join(here, f), join(r.T, 'scripts', f))
      r.put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
      chmodSync(join(r.T, 'node_modules/.bin/biome'), 0o755)
      const bin = join(r.T, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      // the suites' bun: says whether the variable reached it
      writeFileSync(
        join(bin, 'bun'),
        '#!/bin/sh\ncase "$1" in --version) echo 1.4.4 ;; -e) echo 3.99.1 ;; *) echo "dense=${TALOS_RACE_DENSE-none}" >> "$0.log" ;; esac\nexit 0\n',
        { mode: 0o755 },
      )
      r.put('scripts/heavy-lock.sh', 'while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n')
      r.commit({ '.gitignore': 'node_modules\nbin\nlock.log\ncache\n' })
      const base = r.git('rev-parse', 'HEAD')
      r.commit({ 'apps/bridge/src/notify.ts': 'export const n = 2\n' }) // the whole bridge suite, under the lock
      const sha = r.git('rev-parse', 'HEAD')
      const cache = join(r.T, 'cache')
      const out = spawnSync(...groupLimited(scaled(240_000) / 1000, ['bash', 'scripts/gate.sh', '--base', base]), {
        cwd: r.T,
        env: {
          ...env,
          PATH: `${bin}:${env.PATH}`,
          GATE_CORES: '18',
          GATE_LOAD: '0',
          TALOS_CI_CACHE: cache,
          TALOS_RACE_DENSE: '1',
        },
        encoding: 'utf8',
      })
      expect(out.status, out.stderr).toBe(0)
      expect(readFileSync(join(bin, 'bun.log'), 'utf8')).toBe('dense=none\n')
      expect(readFileSync(join(cache, 'gate-results', sha, 'bun-all'), 'utf8')).not.toContain('TALOS_RACE_DENSE')
    })
    it('says the factor and its reason in the gate line', () => {
      const p = plan(18, '40')
      expect(p.err).toMatch(/time factor: 3 \(test budgets x3; load 40 on 18 cores/)
    })
    it('reads the machine when GATE_LOAD is not set: sysctl vm.loadavg, the first two figures', () => {
      const bin = join(rr().T, 'loadbin')
      mkdirSync(bin, { recursive: true })
      const run = (sysctlOut: string | null) => {
        const s = join(bin, 'sysctl')
        writeFileSync(
          s,
          sysctlOut === null
            ? '#!/bin/sh\nexit 1\n'
            : `#!/bin/sh\n[ "$2" = vm.loadavg ] && echo '${sysctlOut}' && exit 0\nexit 1\n`,
        )
        chmodSync(s, 0o755)
        const e: Record<string, string | undefined> = { ...env, PATH: `${bin}:${env.PATH}`, GATE_CORES: '18' }
        delete e.GATE_LOAD
        delete e.TALOS_TEST_TIME_FACTOR
        const out = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', rr().base], {
          cwd: rr().T,
          env: e,
          encoding: 'utf8',
        })
        return /time factor: ([0-9.]+) /.exec(out.stderr)?.[1]
      }
      expect(run('{ 41.20 12.00 5.00 }')).toBe('3') // macOS
      expect(run('{ 1.20 40.00 5.00 }')).toBe('3') // the 5-minute figure
      expect(run('{ 1.20 2.00 50.00 }')).toBe('1') // the 15-minute figure is not read
    })
  })

  it('the gate runs from a sub-folder too (its scripts are named from the top)', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/notify.ts': 'changed\n' })
    const out = spawnSync('bash', ['../../scripts/gate.sh', '--plan', '--base', r.base], {
      cwd: join(r.T, 'apps/bridge'),
      env: { ...env, TALOS_MACHINE: '', GATE_CORES: '2' },
      encoding: 'utf8',
    })
    expect(out.stderr).not.toContain('No such file')
    expect(out.stderr).toContain('set TALOS_MACHINE to this machine')
    expect(out.status).toBe(0)
  })

  it('Node: the .nvmrc major is used from Homebrew or nvm when the one on PATH differs; else one line says what to install', () => {
    const r = repo()
    r.put('.nvmrc', '999\n')
    const real = spawnSync('bash', ['-c', 'command -v node'], { env, encoding: 'utf8' }).stdout.trim()
    const run = (nvm?: string) => {
      const e: Record<string, string | undefined> = { ...env, NVM_DIR: nvm ?? join(r.T, 'no-nvm') }
      return spawnSync('bash', ['scripts/gate.sh', '--checks-only', '--base', r.base], {
        cwd: r.T,
        env: e,
        encoding: 'utf8',
      }).stderr
    }
    // none installed: refused, saying what to install
    expect(run()).toContain('this repo runs on Node 999 (.nvmrc)')
    expect(run()).toContain('brew install node@999, or nvm install 999')
    // an nvm Node 999 (a wrapper that reports 999 and is otherwise the real node): used for the run
    const dir = join(r.T, 'nvm', 'versions', 'node', 'v999.1.0', 'bin')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'node'),
      `#!/bin/sh\ncase "$*" in *process.versions.node*) echo 999; exit 0 ;; esac\nexec ${real} "$@"\n`,
    )
    chmodSync(join(dir, 'node'), 0o755)
    const ok = run(join(r.T, 'nvm'))
    expect(ok).toContain(`using Node 999 from ${dir} for this run (.nvmrc)`)
    expect(ok).not.toContain('this repo runs on Node 999')
  })

  it('test-delta: the checks print one line with the tests the change adds, and a broken counter never fails the gate', () => {
    const r = repo()
    r.put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
    chmodSync(join(r.T, 'node_modules/.bin/biome'), 0o755)
    const bin = join(r.T, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }) // the other steps are stand-ins
    for (const f of [
      'test-delta.ts',
      'timing-lint.ts',
      'timing-lint-pid.ts',
      'timing-lint-swift.ts',
      'check-no-personal.sh',
      'check-token-shapes.sh',
      'denylist.generic.txt',
    ])
      cpSync(join(here, f), join(r.T, 'scripts', f))
    r.put('.gitignore', 'node_modules\nbin\n')
    r.commit({ 'apps/bridge/test/a.test.ts': "it('one', () => {})\nit('two', () => {})\n" })
    const run = () =>
      spawnSync('bash', ['scripts/gate.sh', '--checks-only', '--base', r.base], {
        cwd: r.T,
        env: { ...env, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8',
      })
    const ok = run()
    expect(ok.stderr).toContain('gate: test-delta: net +2 (added 2, removed 0): unit +2 -0')
    expect(ok.status, ok.stderr).toBe(0)
    writeFileSync(join(r.T, 'scripts/test-delta.ts'), 'throw new Error("broken")\n')
    const broken = run()
    expect(broken.stderr).not.toContain('test-delta:')
    expect(broken.status, broken.stderr).toBe(0)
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

    it("runs the broker's three pre-land test files in one vitest run, and each one failing refuses", () => {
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
    })

    it('a nyx change runs the nyx typecheck (npm, its own package) in --checks-only, and its failure refuses; no nyx change runs none', () => {
      const r = checksRepo()
      writeFileSync(
        join(r.bin, 'npm'),
        '#!/bin/sh\necho "$*" >> "$0.log"\n[ "$1" != ci ] || mkdir -p apps/nyx/node_modules\ncase "$*" in *"$FAIL_ON"*) exit 1 ;; esac\nexit 0\n',
        { mode: 0o755 },
      )
      expect(r.run().status).toBe(0)
      expect(existsSync(join(r.bin, 'npm.log'))).toBe(false)
      r.commit({ 'apps/nyx/src/a.ts': 'y\n', 'apps/nyx/package-lock.json': '{}\n' })
      const ok = r.run()
      expect(ok.status, ok.stderr).toBe(0)
      expect(readFileSync(join(r.bin, 'npm.log'), 'utf8')).toContain('run typecheck --prefix apps/nyx\n')
      const bad = r.run('run typecheck')
      expect(bad.status).toBe(1)
      expect(bad.stderr).toContain('REFUSED: nyx typecheck failed')
    })

    it('nyx packages are installed when the lock changes or an install did not finish, not only when node_modules is missing', () => {
      const r = checksRepo()
      writeFileSync(
        join(r.bin, 'npm'),
        '#!/bin/sh\necho "$*" >> "$0.log"\n[ "$1" != ci ] || mkdir -p apps/nyx/node_modules\nexit 0\n',
        {
          mode: 0o755,
        },
      )
      r.commit({ 'apps/nyx/src/a.ts': 'y\n', 'apps/nyx/package-lock.json': '{"v":1}\n' })
      const calls = () => readFileSync(join(r.bin, 'npm.log'), 'utf8').trim().split('\n')
      expect(r.run().status).toBe(0)
      expect(calls()).toEqual([
        'ci --prefix apps/nyx --no-audit --no-fund --ignore-scripts',
        'run typecheck --prefix apps/nyx',
      ])
      r.commit({ 'apps/nyx/src/b.ts': 'y\n' }) // same lock: no second install
      expect(r.run().status).toBe(0)
      expect(calls().filter((l) => l.startsWith('ci '))).toHaveLength(1)
      r.commit({ 'apps/nyx/package-lock.json': '{"v":2}\n' }) // a changed lock: reinstall
      expect(r.run().status).toBe(0)
      expect(calls().filter((l) => l.startsWith('ci '))).toHaveLength(2)
      rmSync(join(r.T, 'apps/nyx/node_modules/.talos-lock-cksum')) // an install that never finished: reinstall
      r.commit({ 'apps/nyx/src/c.ts': 'y\n' })
      expect(r.run().status).toBe(0)
      expect(calls().filter((l) => l.startsWith('ci '))).toHaveLength(3)
    })

    it('the notices check runs after lint, and a stale notices file (pnpm notices:check failing) refuses the gate and writes no stamp', () => {
      const r = checksRepo()
      const ok = r.run()
      expect(ok.status, ok.stderr).toBe(0)
      const calls = readFileSync(join(r.bin, 'pnpm.log'), 'utf8').split('\n')
      expect(calls).toContain('-s --filter @talos-app/web build') // the notices read the built bundle
      expect(calls).toContain('-s notices:check')
      expect(ok.stderr.indexOf('lint ok')).toBeGreaterThan(-1)
      expect(ok.stderr.indexOf('notices ok')).toBeGreaterThan(ok.stderr.indexOf('lint ok'))
      expect(ok.stderr.indexOf('personal ok')).toBeGreaterThan(ok.stderr.indexOf('notices ok'))
      const tip = r.git('rev-parse', 'HEAD')
      r.git('update-ref', '-d', `refs/checks-ok/${tip}`)
      const bad = r.run('notices:check')
      expect(bad.status).toBe(1)
      expect(bad.stderr).toContain('REFUSED: notices failed')
      expect(r.stampOf(tip)).toBeNull()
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

    it('the default base and --base origin/main, both behind HEAD, still stamp', () => {
      const r = checksRepo()
      const tip = r.git('rev-parse', 'HEAD')
      r.git('update-ref', 'refs/remotes/origin/main', r.base)
      const withBase = (...args: string[]) =>
        spawnSync('bash', ['scripts/gate.sh', '--checks-only', ...args], {
          cwd: r.T,
          env: { ...env, PATH: `${r.bin}:${process.env.PATH}`, FAIL_ON: '@@none@@' },
          encoding: 'utf8',
        })
      for (const args of [[], ['--base', 'origin/main']]) {
        r.git('update-ref', '-d', `refs/checks-ok/${tip}`)
        const p = withBase(...args)
        expect(p.status, p.stderr).toBe(0)
        expect(p.stderr).not.toContain('no READY stamp')
        expect(r.stampOf(tip), args.join(' ')).toContain(`object ${tip}\n`)
      }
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

    it('a checks-only run with no base skips timing and exec bits, says so, and writes no stamp', () => {
      const r = checksRepo()
      const p = spawnSync('bash', ['scripts/gate.sh', '--full', '--checks-only'], {
        cwd: r.T,
        env: { ...env, PATH: `${r.bin}:${process.env.PATH}`, FAIL_ON: '@@none@@', COMMIT_DURING: '' },
        encoding: 'utf8',
      })
      expect(p.stderr).toContain('timing: no base to diff against, skipped')
      expect(p.stderr).toContain('no checks-only stamp: a step was skipped above (timing exec bits)')
      expect(r.stampOf(r.git('rev-parse', 'HEAD'))).toBeNull()
    })

    it('the pre-land step belongs to --checks-only alone: a plain plan does not list it', () => {
      const r = checksRepo()
      expect(r.plan()).not.toContain('pre-land')
      expect(r.plan('--checks-only')).toContain('pre-land')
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

  it("a gate run sweeps its $TMPDIR's old test folders once, first (tmp-sweep.sh); --plan touches nothing", () => {
    const r = repo()
    for (const f of ['tmp-sweep.sh', 'tmp-sweep-prefixes.txt']) cpSync(join(here, f), join(r.T, 'scripts', f))
    const tmp = join(r.T, 'tmp')
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    for (const n of ['talos-bridge-test-aaaaaa', 'other-aaaaaa']) {
      mkdirSync(join(tmp, n), { recursive: true })
      utimesSync(join(tmp, n), old, old)
    }
    const run = (...a: string[]) =>
      spawnSync('bash', ['scripts/gate.sh', ...a, '--base', r.base], {
        cwd: r.T,
        env: { ...env, TMPDIR: tmp },
        encoding: 'utf8',
      })
    run('--plan')
    run('--in-heavy-lock') // the suites' second pass: the run outside it swept already
    expect(readdirSync(tmp).sort()).toEqual(['other-aaaaaa', 'talos-bridge-test-aaaaaa'])
    expect(run('--checks-only').stderr).toContain('gate: removed 1 test folders older than a day from')
    expect(readdirSync(tmp)).toEqual(['other-aaaaaa'])
  })

  it('a protocol or testkit change runs the whole bridge suite, which imports them everywhere', () => {
    const r = repo()
    r.commit({ 'packages/testkit/src/clock.ts': 'y\n' })
    expect(r.plan()).toEqual([...CHECKS, 'vitest', '\tpackages/testkit/src/clock.ts', 'bun-all'])
  })

  it('a shell script runs the tests that name it', () => {
    const r = repo()
    r.commit({ 'scripts/thing.sh': 'y\n' })
    expect(r.plan()).toEqual([...CHECKS, 'vitest', '\tscripts/thing.test.ts'])
  })

  it('a kit/ change, or a script, runs the tests that list its folder (found by grep, not by a list), and no others', () => {
    const r = repo()
    // a test that reads kit/scripts by listing it, one that hashes kit/ as a tree, and one that names kit/ only in passing
    r.put('scripts/kit-scan.test.ts', "const all = readdirSync(join(ROOT, 'kit/scripts'))\n")
    r.put('scripts/kit-tree.test.ts', "git(['ls-tree', '-r', 'HEAD', '--', 'kit'])\n")
    r.commit({ 'scripts/other.test.ts': "const p = join(ROOT, 'kit/SOURCE')\n" })
    const tests = r.git('rev-parse', 'HEAD') // the change is measured from here: the tests are not part of it
    r.commit({ 'kit/scripts/install.sh': 'y\n' })
    expect(r.plan('--base', tests)).toEqual([
      ...CHECKS,
      'vitest',
      '\tscripts/kit-scan.test.ts',
      '\tscripts/kit-tree.test.ts',
      'bun-all', // the bridge tests read kit/ too
    ])
    r.commit({ 'kit/agents/reviewer.md': 'z\n' }) // not code, still read by the tree test
    expect(r.plan('--base', r.git('rev-parse', 'HEAD~1'))).toEqual([
      ...CHECKS,
      'vitest',
      '\tscripts/kit-tree.test.ts',
      'bun-all',
    ])
  })

  it('an apps/windows script: a test that lists a top-level folder like apps is not pulled in; one for its own folder is', () => {
    const r = repo()
    // a bridge test that lists files and names 'apps' (to build a path), and one that lists apps/windows/distro itself
    r.put('apps/bridge/test/tools.test.ts', "const all = readdirSync(join(ROOT, 'apps'))\n")
    r.put('scripts/distro-scan.test.ts', "for (const f of readdirSync(join(ROOT, 'apps/windows/distro'))) check(f)\n")
    r.put('scripts/windows-scan.test.ts', "git(['ls-files', '--', 'apps/windows'])\n")
    r.git('add', '-A')
    r.git('commit', '-qm', 'tests')
    const tests = r.git('rev-parse', 'HEAD')
    r.commit({ 'apps/windows/distro/talos-wsl.sh': 'y\n' })
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', tests], { cwd: r.T, env, encoding: 'utf8' })
    expect(p.stdout.trim().split('\n')).toEqual([
      ...CHECKS,
      'vitest',
      '\tscripts/distro-scan.test.ts',
      '\tscripts/windows-scan.test.ts',
    ])
    // --plan says which folder each was picked for
    expect(p.stderr).toContain('scripts/distro-scan.test.ts <- apps/windows/distro')
    expect(p.stderr).toContain('scripts/windows-scan.test.ts <- apps/windows')
    expect(p.stderr).not.toContain('apps/bridge/test/tools.test.ts')
  })

  it('a test file that matches a `// gate-reads:` line runs that guard, a deleted one too; * takes / as well', () => {
    const r = repo()
    r.put('scripts/scan.test.ts', "// gate-reads: apps/web/test/*.test.ts *.spec.ts\nconst all = walk('test')\n")
    r.commit({ 'scripts/other.test.ts': "const s = '// gate-reads: apps/relay/*'\n" }) // only a line of its own counts
    const tests = r.git('rev-parse', 'HEAD')
    r.commit({ 'apps/web/test/deep/a.test.ts': 'x\n', 'apps/relay/test/b.test.ts': 'x\n' })
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', tests], { cwd: r.T, env, encoding: 'utf8' })
    expect(p.stdout.trim().split('\n')).toEqual([
      ...CHECKS,
      'vitest',
      '\tapps/relay/test/b.test.ts',
      '\tapps/web/test/deep/a.test.ts',
      '\tscripts/scan.test.ts',
    ])
    expect(p.stderr).toContain('scripts/scan.test.ts <- apps/web/test/deep/a.test.ts (reads it)')
    const before = r.git('rev-parse', 'HEAD')
    r.git('rm', '-q', 'apps/web/test/deep/a.test.ts')
    r.git('commit', '-qm', 'rm')
    expect(r.plan('--base', before)).toEqual([...CHECKS, 'vitest', '\tscripts/scan.test.ts', 'vitest-project', '\tweb'])
  })

  it('a changed or deleted test file runs the tests that open it by name: a doc test cites the titles of relay tests (bc69061a)', () => {
    const r = repo()
    r.put('apps/relay/test/auth/pair-fixture.test.ts', "it('minted', () => {})\n")
    r.put(
      'scripts/security-doc.test.ts',
      "const relayTest = (n: string) => read(join(root, 'apps/relay/test/auth', n))\nrelayTest('pair-fixture.test.ts')\n",
    )
    r.put('scripts/other-doc.test.ts', "relayTest('another.test.ts')\n") // names a different test
    r.git('add', '-A')
    r.git('commit', '-qm', 'tests')
    const tests = r.git('rev-parse', 'HEAD')
    r.commit({ 'apps/relay/test/auth/pair-fixture.test.ts': "it('minted, renamed', () => {})\n" })
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', tests], { cwd: r.T, env, encoding: 'utf8' })
    expect(p.stdout.trim().split('\n')).toEqual([
      ...CHECKS,
      'vitest',
      '\tapps/relay/test/auth/pair-fixture.test.ts',
      '\tscripts/security-doc.test.ts',
    ])
    expect(p.stderr).toContain('scripts/security-doc.test.ts <- apps/relay/test/auth/pair-fixture.test.ts (names it)')
    // a deleted test: the doc test still cites it, so it runs (and goes red)
    const before = r.git('rev-parse', 'HEAD')
    r.git('rm', '-q', 'apps/relay/test/auth/pair-fixture.test.ts')
    r.git('commit', '-qm', 'rm')
    expect(r.plan('--base', before)).toEqual([
      ...CHECKS,
      'vitest',
      '\tscripts/security-doc.test.ts',
      'vitest-project',
      '\trelay',
    ])
  })

  it('install.sh is read by name too, a deleted one included: the tests that name it run', () => {
    const r = repo()
    r.put('install.sh', '#!/bin/sh\n')
    r.put('scripts/uses-install.test.ts', "const s = join(root, 'install.sh')\n")
    r.git('add', '-A')
    r.git('commit', '-qm', 'tests')
    const before = r.git('rev-parse', 'HEAD')
    r.git('rm', '-q', 'install.sh')
    r.git('commit', '-qm', 'rm')
    expect(r.plan('--base', before)).toEqual([...CHECKS, 'vitest', '\tscripts/uses-install.test.ts'])
  })

  it("the repository's guards over test files run when a test file they read changes: the ci-requires guard for a bridge test", () => {
    const r = repo()
    // the guards as they are in this repository, so what each declares is what is checked
    const guards = [
      'scripts/test-parallel.test.ts', // the ci-requires headers, and bun's own list of the bridge's test files
      'apps/bridge/test/install-sandbox.test.ts', // no bridge test runs install.sh outside a temp folder
      'scripts/ci-local-check-titan.test.ts', // the macOS-only list against every test file check runs
      'scripts/ci-affected.test.ts', // ci-affected.sh lists what the install and kit tests import
    ]
    for (const g of guards) r.put(g, readFileSync(join(here, '..', g), 'utf8'))
    r.put('apps/bridge/test/supervisor/cli.test.ts')
    r.put('apps/bridge/test-contract/a.contract.vitest.ts')
    r.put('packages/protocol/test/p.test.ts')
    r.commit({ 'scripts/root-install.test.ts': 'x\n' })
    const titan = '\tscripts/ci-local-check-titan.test.ts'
    const planAfter = (files: Record<string, string>) => {
      const base = r.git('rev-parse', 'HEAD')
      r.commit(files)
      return r.plan('--base', base)
    }
    expect(planAfter({ 'apps/bridge/test/supervisor/cli.test.ts': 'tmux\n' })).toEqual([
      ...CHECKS,
      'vitest',
      titan,
      '\tscripts/test-parallel.test.ts',
      'bun',
      '\tapps/bridge/test/install-sandbox.test.ts',
      '\tapps/bridge/test/supervisor/cli.test.ts',
    ])
    expect(planAfter({ 'apps/bridge/test/new.test.ts': 'x\n' })).toEqual([
      ...CHECKS,
      'vitest',
      titan,
      '\tscripts/test-parallel.test.ts',
      'bun',
      '\tapps/bridge/test/install-sandbox.test.ts',
      '\tapps/bridge/test/new.test.ts',
    ])
    expect(planAfter({ 'apps/bridge/test-contract/a.contract.vitest.ts': 'y\n' })).toEqual([
      ...CHECKS,
      'vitest',
      titan,
      'bun-all',
    ])
    expect(planAfter({ 'packages/protocol/test/p.test.ts': 'y\n' })).toEqual([
      ...CHECKS,
      'vitest',
      '\tpackages/protocol/test/p.test.ts',
      titan,
    ])
    expect(planAfter({ 'scripts/root-install.test.ts': 'y\n' })).toEqual([
      ...CHECKS,
      'vitest',
      '\tscripts/ci-affected.test.ts',
      titan,
      '\tscripts/root-install.test.ts',
      'corepack-install',
    ])
    // deleted: the ci-requires guard still runs (its list of exceptions names files that must exist)
    const base = r.git('rev-parse', 'HEAD')
    r.git('rm', '-q', 'apps/bridge/test/supervisor/cli.test.ts')
    r.git('commit', '-qm', 'rm')
    expect(r.plan('--base', base)).toEqual([...CHECKS, 'vitest', titan, '\tscripts/test-parallel.test.ts', 'bun-all'])
  })

  it("a changed .ts file under the spawn scan's roots runs the spawn guard (60e596d0c: a scripts-only test change broke it)", () => {
    const guard = 'apps/bridge/test/test-bridge-spawn.test.ts'
    const text = readFileSync(join(here, '..', guard), 'utf8')
    const r = repo()
    r.put(guard, text)
    r.put('scripts/x.test.ts')
    r.commit({ 'apps/web/src/a.ts': 'x\n' })
    const planAfter = (files: Record<string, string>) => {
      const base = r.git('rev-parse', 'HEAD')
      r.commit(files)
      return r.plan('--base', base)
    }
    const p = planAfter({ 'scripts/x.test.ts': 'y\n' })
    expect(p).toContain('\tscripts/x.test.ts')
    expect(p).toContain(`\t${guard}`)
    // the roots are read from the guard itself, so a new root cannot be left out of the mapping
    const roots = [...(/const ROOTS = \[([^\]]*)\]/.exec(text)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(
      (m) => m[1] as string,
    )
    expect(roots.length).toBeGreaterThan(3)
    for (const root of roots) {
      const p = planAfter({ [`${root}/deep/y.ts`]: 'y\n' })
      // a file under apps/bridge/ plans the whole bridge suite, the guard with it
      if (root.startsWith('apps/bridge/')) expect(p, root).toContain('bun-all')
      else expect(p, root).toContain(`\t${guard}`)
    }
    // a file outside the roots, or not a .ts file, does not
    expect(planAfter({ 'docs/a.md': 'y\n' })).not.toContain(`\t${guard}`)
    expect(planAfter({ 'scripts/z.sh': 'y\n' })).not.toContain(`\t${guard}`)
  })

  it('counts uncommitted and untracked files too: the gate checks what is on disk', () => {
    const r = repo()
    r.put('apps/web/src/a.ts', 'edited\n')
    r.put('apps/web/src/new.ts', 'new\n')
    expect(r.plan()).toEqual([...CHECKS, 'vitest', '\tapps/web/src/a.ts', '\tapps/web/src/new.ts'])
  })

  it('a deleted file is not handed to vitest related; in a Vitest app its whole project runs (a test may read it by path)', () => {
    const r = repo()
    r.git('rm', '-q', 'apps/web/src/a.ts')
    r.git('commit', '-qm', 'rm')
    expect(r.plan()).toEqual([...CHECKS, 'vitest-project', '\tweb'])
    const two = repo()
    two.commit({ 'apps/relay/src/r.ts': 'x\n', 'apps/mobile/src/m.ts': 'x\n', 'apps/web/src/b.ts': 'x\n' })
    const base = two.git('rev-parse', 'HEAD')
    two.git('rm', '-q', 'apps/relay/src/r.ts', 'apps/mobile/src/m.ts', 'apps/web/src/b.ts', 'apps/web/src/a.ts')
    two.git('commit', '-qm', 'rm')
    const p = two.gate('--plan', '--base', base)
    expect(p.stdout.trim().split('\n')).toEqual([...CHECKS, 'vitest-project', '\tmobile', '\trelay', '\tweb']) // each once
    const docs = repo()
    docs.git('rm', '-q', 'docs/a.md')
    docs.git('commit', '-qm', 'rm')
    expect(docs.plan()).toEqual(CHECKS) // not in a Vitest app
  })

  /** A repo whose tests read some words and assets, and the commit to measure from. */
  const withReaders = () => {
    const r = repo()
    r.commit({
      'apps/web/test/docs.test.ts': "const page = readFileSync('docs/GUIDE.md', 'utf8')\n",
      'apps/web/test/doc.test.tsx': "const page = 'docs/GUIDE.md'\n",
      'scripts/setup.test.ts': "const doc = join(root, 'docs', 'GUIDE.md')\n",
      'apps/bridge/test/icon.test.ts': "const icon = 'apps/web/public/icon.png'\n",
      // near misses: another file whose name holds this one, and a dot that is not a dot
      'apps/web/test/near.test.ts': "const a = 'docs/GUIDE.mdx'\nconst b = 'docs/GUIDExmd'\n",
      'scripts/odd.test.ts': "const odd = 'docs/my [1] page.md'\n",
      'docs/GUIDE.md': 'words\n',
      'docs/OTHER.md': 'words\n',
      'docs/my [1] page.md': 'words\n',
      'apps/web/public/icon.png': 'png\n',
    })
    const base = r.git('rev-parse', 'HEAD')
    const plan = (...a: string[]) => {
      const p = r.gate('--plan', '--base', base, ...a)
      expect(p.status, p.stderr).toBe(0)
      return { out: p.stdout.trim().split('\n'), why: p.stderr }
    }
    return { r, plan }
  }

  it('a words or asset file plans the tests that name it, by path or by file name in quotes, and no near miss', () => {
    const { r, plan } = withReaders()
    r.commit({ 'docs/GUIDE.md': 'more words\n' })
    const doc = plan()
    expect(doc.out).toEqual([
      ...CHECKS,
      'vitest',
      '\tapps/web/test/doc.test.tsx', // a .tsx test reads it too
      '\tapps/web/test/docs.test.ts',
      '\tscripts/setup.test.ts', // by its file name in quotes
    ])
    expect(doc.why).toContain('apps/web/test/docs.test.ts <- docs/GUIDE.md (names it)')
  })

  it('an asset a bridge test names runs that test under bun', () => {
    const { r, plan } = withReaders()
    r.commit({ 'apps/web/public/icon.png': 'png 2\n' })
    expect(plan().out).toEqual([...CHECKS, 'bun', '\tapps/bridge/test/icon.test.ts'])
  })

  it('a deleted or renamed doc still runs its readers', () => {
    const { r, plan } = withReaders()
    r.git('mv', 'docs/GUIDE.md', 'docs/MOVED.md')
    r.git('commit', '-qm', 'mv')
    expect(plan().out).toContain('\tapps/web/test/docs.test.ts')
  })

  it('a name with a space and brackets is found; a doc no reader names plans nothing', () => {
    const { r, plan } = withReaders()
    r.commit({ 'docs/my [1] page.md': 'more\n' })
    expect(plan().out).toEqual([...CHECKS, 'vitest', '\tscripts/odd.test.ts'])
    const other = withReaders()
    other.r.commit({ 'docs/OTHER.md': 'more\n' })
    expect(other.plan().out).toEqual(CHECKS)
  })

  it('--checks-only plans no readers and no whole project', () => {
    const { r, plan } = withReaders()
    r.git('rm', '-q', 'docs/GUIDE.md', 'apps/web/src/a.ts')
    r.git('commit', '-qm', 'rm')
    expect(plan().out).toContain('vitest-project')
    expect(plan('--checks-only').out).toEqual([...CHECKS, 'pre-land'])
  })

  it('a doc no test names still runs no suite', () => {
    const r = repo()
    r.commit({ 'docs/a.md': 'changed\n', 'docs/new page.md': 'x\n' })
    expect(r.plan()).toEqual(CHECKS)
  })

  it('--full runs every Vitest project and the whole bridge suite, and no browser step (browser testing is ad-hoc live runs)', () => {
    const r = repo()
    expect(r.plan('--full')).toEqual([...CHECKS, 'vitest-all', 'bun-all'])
  })
})

describe('gate.sh names Bun and its SQLite, and refuses a Bun below the floor', () => {
  /** A repo whose gate gets past its stand-ins to the Bun check: `bunVersion` is what the fake bun reports. */
  const run = (bunVersion: string | null, change: Record<string, string>) => {
    const r = repo()
    r.put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
    chmodSync(join(r.T, 'node_modules/.bin/biome'), 0o755)
    const bin = join(r.T, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\necho "pnpm $*" >> "$0.log"\nexit 0\n', { mode: 0o755 })
    if (bunVersion !== null)
      writeFileSync(
        join(bin, 'bun'),
        `#!/bin/sh\ncase "$1" in --version) echo ${bunVersion} ;; -e) echo 3.99.1 ;; *) echo "bun $*" >> "$0.log" ;; esac\nexit 0\n`,
        { mode: 0o755 },
      )
    r.put('.gitignore', 'node_modules\nbin\n')
    r.commit(change)
    // PATH without any real bun: only the stand-in (or none). A folder that holds a real bun is not dropped (on Arch that is
    // /usr/bin, with bash and git in it): it is replaced by a folder of links to everything in it but bun.
    const path = [
      bin,
      ...(process.env.PATH ?? '').split(':').map((d, i) => {
        if (!d || !existsSync(join(d, 'bun'))) return d
        const mirror = join(bin, `path-${i}`) // inside bin: ignored, so the gate sees no new files
        mkdirSync(mirror)
        for (const name of readdirSync(d)) if (name !== 'bun') symlinkSync(join(d, name), join(mirror, name))
        return mirror
      }),
    ].join(':')
    const p = spawnSync('bash', ['scripts/gate.sh', '--base', r.base], {
      cwd: r.T,
      env: { ...env, PATH: path },
      encoding: 'utf8',
    })
    return { ...p, ran: existsSync(join(bin, 'pnpm.log')) }
  }
  const bridge = { 'apps/bridge/src/notify.ts': 'changed\n' }

  it('says which Bun and SQLite every run uses', () => {
    const p = run('1.4.4', { 'docs/a.md': 'changed\n' })
    expect(p.stderr).toContain('gate: bun 1.4.4, SQLite 3.99.1 (bun:sqlite)')
    expect(p.stderr).not.toContain('older than')
  })

  it('the floor itself and anything newer run the bridge tests', () => {
    for (const v of ['1.4.4', '1.4.5', '1.10.0', '2.0.0', '1.4.4-canary.3']) {
      const p = run(v, bridge)
      expect(p.stderr, v).toContain(`gate: bun ${v}, SQLite 3.99.1 (bun:sqlite)`)
      expect(p.stderr, v).not.toContain('older than 1.4.4')
    }
  }, 60_000) // five whole fake gates, about 6 s each on a busy Mac

  it('an older Bun refuses when the bridge tests would run, before any step runs', () => {
    for (const v of ['1.4.3', '1.3.11', '1.3.12', '1.3.10', '0.9', 'garbage']) {
      const p = run(v, bridge)
      expect(p.status, v).toBe(1)
      expect(p.stderr, v).toContain(`gate: REFUSED: bun ${v} is older than 1.4.4, the repo's floor`)
      expect(p.ran, v).toBe(false) // not even the type check ran
    }
  })

  it('an older Bun is named but not refused when no bridge test runs; no Bun at all is said too', () => {
    const old = run('1.3.11', { 'docs/a.md': 'changed\n' })
    expect(old.stderr).toContain('gate: bun 1.3.11, SQLite 3.99.1 (bun:sqlite)')
    expect(old.stderr).not.toContain('older than')
    expect(old.ran).toBe(true) // the gate went on to its steps
    expect(run(null, { 'docs/a.md': 'changed\n' }).stderr).toContain('gate: no bun on PATH')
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

  it('an unknown option is an error, not a gate that passed', () => {
    const r = repo()
    expect(r.gate('--fastest').status).toBe(64)
  })
})
