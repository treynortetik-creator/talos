// The pre-push hook and the gate it hands over to (scripts/gate.sh), for real: a temp repo, a bare origin, a real `git push`,
// the real hook, gate and installer, with stand-ins for biome, pnpm and bun that write down what they were asked to do.
// A check that only lives in a doc gets skipped, so what matters here is that `pnpm install` turns it on for every worktree and that a failing check really stops the push.

import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { fakeTool } from './fake-tool'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) }) // real git pushes, beside other suites on a loaded Mac
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'pp-'))
  dirs.push(T)
  const clone = join(T, 'clone')
  const log = join(T, 'calls.log')
  const bin = join(T, 'bin')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CALLS: log,
    TALOS_MACHINE: '',
    TALOS_CI_CACHE: join(T, 'cache'), // the log of fast-gate fallbacks goes here, never to the real ~/.cache/talos-ci
    TALOS_CI_NESTED: '0',
    TALOS_NO_HOOKS: '0',
    // a landing that runs this suite under `gate.sh --full` exports GATE_FULL=1: the hook must see only what each test sets
    GATE_FULL: '',
    // the light gate's vitest worker count is CI_WORKERS or 4: a runner that exports CI_WORKERS must not change what each test expects
    CI_WORKERS: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  }
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, env, encoding: 'utf8' })
  const ok = (cwd: string, ...a: string[]) => {
    const r = git(cwd, ...a)
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  mkdirSync(bin)
  const stub = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true })
    fakeTool(dirname(path), basename(path), `#!/bin/sh\n${body}\n`)
  }
  // pnpm: the typecheck stand-in; biome: lives in node_modules like the real one. FAIL=<tool> turns it red.
  stub(join(bin, 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; [ "$FAIL" = pnpm ] && exit 1; exit 0')
  // bun: the bridge suite's stand-in (the gate runs it in apps/bridge)
  // the gate asks every bun its version and its SQLite's first (named at the top of each run): answered, not logged
  stub(
    join(bin, 'bun'),
    'case "$1" in --version) echo 1.4.4; exit 0 ;; -e) echo 3.45.0; exit 0 ;; esac; echo "bun $*" >> "$CALLS"; [ "$FAIL" = bun ] && exit 1; exit 0',
  )
  mkdirSync(clone)
  ok(clone, 'init', '-q', '-b', 'main')
  for (const f of [
    'pre-push.sh',
    'verified-trailer.sh',
    'gate.sh',
    'talos-machine.sh',
    'path-fold.sh',
    'install-hooks.sh',
    'check-no-personal.sh',
    'check-token-shapes.sh',
    'denylist.generic.txt',
  ]) {
    mkdirSync(join(clone, 'scripts'), { recursive: true })
    cpSync(join(here, f), join(clone, 'scripts', f))
  }
  cpSync(join(here, 'gate'), join(clone, 'scripts/gate'), { recursive: true })
  cpSync(join(repoRoot, '.githooks'), join(clone, '.githooks'), { recursive: true })
  const put = (file: string, text = 'x\n') => {
    mkdirSync(dirname(join(clone, file)), { recursive: true })
    writeFileSync(join(clone, file), text)
  }
  // no e2e package: the gate's e2e step (gate.test.ts) would need Playwright in this clone
  for (const p of ['apps/web', 'apps/relay', 'packages/protocol']) put(`${p}/tsconfig.json`, '{}\n')
  put('apps/web/src/a.ts')
  put('apps/bridge/package.json', '{}\n') // the gate runs the bridge suite in there
  put('docs/a.md')
  put('.gitignore', 'node_modules\n')
  ok(clone, 'add', '-A')
  ok(clone, 'commit', '-qm', 'base')
  const origin = join(T, 'origin.git')
  ok(T, 'clone', '-q', '--bare', clone, origin)
  ok(clone, 'remote', 'add', 'origin', origin)
  ok(clone, 'fetch', '-q', 'origin')
  ok(clone, 'checkout', '-qb', 'feat')
  stub(join(clone, 'node_modules/.bin/biome'), 'echo "biome $*" >> "$CALLS"; [ "$FAIL" = biome ] && exit 1; exit 0')
  const install = (e: Record<string, string> = {}) =>
    spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: clone, env: { ...env, ...e }, encoding: 'utf8' })
  const change = (files: Record<string, string>, remove: string[] = []) => {
    for (const [f, t] of Object.entries(files)) put(f, t)
    for (const f of remove) rmSync(join(clone, f))
    ok(clone, 'add', '-A')
    ok(clone, 'commit', '-qm', 'change')
  }
  const push = (e: Record<string, string> = {}, ...a: string[]) => {
    rmSync(log, { force: true })
    const r = spawnSync('git', ['push', '-q', 'origin', ...(a.length ? a : ['HEAD:refs/heads/feat'])], {
      cwd: clone,
      env: { ...env, ...e },
      encoding: 'utf8',
    })
    return { code: r.status, err: r.stderr }
  }
  // the timing lint is told the base by sha: that sha is not what these tests pin
  const calls = () =>
    (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).map((c) =>
      c.replace(/^(pnpm -s timing-lint --changed) [0-9a-f]{7,40}$/, '$1 <base>'),
    )
  return { T, clone, origin, env, git, ok, install, change, push, calls, stub }
}

// What the gate was asked to run, in order: the stand-ins write one line per call.
const TYPECHECK = 'pnpm -s typecheck'
const LINT = 'biome check .'
const NOTICES = ['pnpm -s --filter @talos-app/web build', 'pnpm -s notices:check'] // the notices read the built web bundle
const SIZE = 'pnpm exec vitest run --project scripts scripts/size-budget.test.ts'
const RETRIES = 'pnpm exec vitest run --project scripts scripts/ci-no-retries.test.ts'

describe('pre-push hook', () => {
  it('`pnpm install` turns it on, and a failing check stops the push', () => {
    const r = setup()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    expect(r.push({}).code).toBe(0) // before the install: no hook
    expect(r.calls()).toEqual([])

    expect(r.install().status).toBe(0)
    r.change({ 'apps/web/src/b.ts': 'z\n' })
    const biome = r.push({ FAIL: 'biome' })
    expect(biome.code).not.toBe(0)
    expect(biome.err).toContain('gate: REFUSED: lint failed')
    expect(r.ok(r.origin, 'rev-parse', 'feat')).not.toBe(r.ok(r.clone, 'rev-parse', 'HEAD')) // it did not get there

    const tsc = r.push({ FAIL: 'pnpm' })
    expect(tsc.code).not.toBe(0)
    expect(tsc.err).toContain('gate: REFUSED: typecheck failed')
    const p = r.push({})
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('gate: passed')
    expect(r.ok(r.origin, 'rev-parse', 'feat')).toBe(r.ok(r.clone, 'rev-parse', 'HEAD'))
  })

  it('a failing size budget or touched suite stops the push too', () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    r.stub(join(r.T, 'bin', 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; case "$*" in *size-budget*) exit 1 ;; esac; exit 0')
    const size = r.push()
    expect(size.code).not.toBe(0)
    expect(size.err).toContain('gate: REFUSED: size failed')
    r.stub(join(r.T, 'bin', 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; case "$*" in *related*) exit 1 ;; esac; exit 0')
    const suite = r.push()
    expect(suite.code).not.toBe(0)
    expect(suite.err).toContain('gate: REFUSED: tests (vitest related) failed')
  })

  // Sample values are assembled at run time so this file itself holds nothing the personal-data scan would flag.
  const bad = ['jo.smith', '@', 'gmail.com'].join('')

  it('a hit already on main is not blamed on this push, but the tree check still refuses it: main must be clean', () => {
    const r = setup()
    r.install()
    r.ok(r.origin, 'update-ref', 'refs/heads/main', r.ok(r.clone, 'rev-parse', 'main'))
    r.change({ 'docs/old.md': `write to ${bad}\n` })
    r.ok(r.clone, 'update-ref', 'refs/remotes/origin/main', 'HEAD') // pretend that commit already reached origin/main
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    const p = r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).not.toContain('the personal-data check failed on commit') // the range scan skips main's commits
    expect(p.err).toContain('gate: REFUSED: personal failed')
    expect(p.err).toContain('docs/old.md')
    expect(p.err).not.toContain(bad) // named by file and line, never printed
  })

  it('there is no warning-only mode: TALOS_PERSONAL_SCAN=warn still stops the push', () => {
    const r = setup()
    r.install()
    r.change({ 'docs/a.md': `write to ${bad}\n` })
    const p = r.push({ TALOS_PERSONAL_SCAN: 'warn' })
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('docs/a.md:1')
    expect(p.err).not.toContain('the push goes on')
    expect(p.err).not.toContain(bad)
  })

  it('a push is stopped for personal data even with no node_modules', () => {
    const r = setup()
    r.install()
    rmSync(join(r.clone, 'node_modules'), { recursive: true })
    r.change({ 'docs/a.md': `write to ${bad}\n` })
    const p = r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('check-no-personal: FAILED')
  })

  it('a missing check script stops the push; it is not read as a pass', () => {
    const r = setup()
    r.install()
    r.change({}, ['scripts/check-no-personal.sh'])
    const p = r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('check-no-personal.sh is missing')
  })

  it("a worktree runs the owner's private list from the main checkout, where the gitignored file lives", () => {
    const secret = 'zq-private-marker-77'
    const r = setup()
    r.install()
    // The private list exists only in the main checkout, gitignored, like the real one.
    writeFileSync(join(r.clone, 'scripts/personal-denylist.txt'), `.*\t-\t${secret}\n`)
    r.ok(r.clone, 'checkout', '-q', 'main')
    const wt = join(r.T, 'wt2')
    r.ok(r.clone, 'worktree', 'add', '-q', '-b', 'other2', wt, 'HEAD')
    expect(existsSync(join(wt, 'scripts/personal-denylist.txt'))).toBe(false)
    r.stub(join(wt, 'node_modules/.bin/biome'), 'exit 0')
    mkdirSync(join(wt, 'docs'), { recursive: true })
    writeFileSync(join(wt, 'docs/n.md'), `notes ${secret}\n`)
    r.ok(wt, 'add', '-A')
    r.ok(wt, 'commit', '-qm', 'n')
    const p = r.git(wt, 'push', '-q', 'origin', 'HEAD:refs/heads/other2')
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('personal-denylist.txt rule line')
    expect(p.stderr).not.toContain(secret) // the hit is named by file and line, never printed
    // Without the list anywhere, the hook and the gate say only the generic rules ran, instead of implying more.
    rmSync(join(r.clone, 'scripts/personal-denylist.txt'))
    const q = r.git(wt, 'push', '-q', 'origin', 'HEAD:refs/heads/other2')
    expect(q.status, q.stderr).toBe(0)
    expect(q.stderr).toContain('only the generic personal-data rules ran')
    expect(q.stderr).toContain('gate: no private list')
  })

  // the PATH below keeps /usr/bin and /bin for git and the shell: a machine with a system bun there (Arch's package) cannot hide it
  it.skipIf(existsSync('/usr/bin/bun') || existsSync('/bin/bun'))(
    'bridge tests need bun: without it the push is refused, not waved through (skipped where bun is in /usr/bin or /bin)',
    () => {
      const r = setup()
      r.install()
      r.change({ 'apps/bridge/test/x.test.ts': 'y\n' })
      const PATH = `${join(r.T, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`
      rmSync(join(r.T, 'bin', 'bun'))
      const p = r.push({ PATH })
      expect(p.code).not.toBe(0)
      expect(p.err).toContain('gate: REFUSED: no bun on PATH')
    },
  )

  it('a push it cannot place at all runs the full gate, it does not wave it through', () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    r.ok(r.clone, 'update-ref', '-d', 'refs/remotes/origin/main') // no origin/main to diff against
    expect(r.push().code).toBe(0)
    // no base to diff against: the timing lint (new and changed lines) says so and is skipped
    expect(r.calls()).toEqual([
      TYPECHECK,
      LINT,
      ...NOTICES,
      SIZE,
      RETRIES,
      'pnpm exec vitest run',
      'bun run scripts/test-parallel.ts',
    ])
  })

  it("files on disk that aren't what is being pushed refuse the push", () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'committed\n' })
    writeFileSync(join(r.clone, 'apps/web/src/b.ts'), 'edited, not committed\n')
    const p = r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain("REFUSED: the files on disk aren't what you are pushing")
    expect(r.calls()).toEqual([])
  })

  it('with no node_modules it refuses: a gate that cannot run is not a pass', () => {
    const r = setup()
    r.install()
    r.change({ 'apps/web/src/b.ts': 'y\n' })
    rmSync(join(r.clone, 'node_modules'), { recursive: true })
    const p = r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('gate: REFUSED: no node_modules here: run pnpm install')
  })
})

describe('pre-push hook: a push of refs/heads/sdk alone gets the light gate', () => {
  const LIGHT_SAYS = 'pre-push: a push of refs/heads/sdk alone: the light gate'
  // a change that the full path would run the whole bridge suite for (the protocol), and the related Vitest files for
  const sdkSetup = () => {
    const r = setup()
    r.install()
    r.change({ 'packages/protocol/src/x.ts': 'y\n' })
    return r
  }

  it('sdk beside main takes the full path', () => {
    const r = sdkSetup()
    const p = r.push({}, 'HEAD:refs/heads/sdk', 'HEAD:refs/heads/main')
    expect(p.code, p.err).toBe(0)
    expect(p.err).not.toContain(LIGHT_SAYS)
    expect(r.calls()).toContain('bun run scripts/test-parallel.ts')
  })

  it('GATE_FULL=1 still asks for the full gate on an sdk push, and a failing check still stops the light one', () => {
    const r = sdkSetup()
    const full = r.push({ GATE_FULL: '1' }, 'HEAD:refs/heads/sdk')
    expect(full.code, full.err).toBe(0)
    expect(full.err).not.toContain(LIGHT_SAYS)
    expect(full.err).toContain('pre-push: the full gate (GATE_FULL=1)')
    expect(r.calls()).toContain('bun run scripts/test-parallel.ts')
    r.change({ 'packages/protocol/src/x.ts': 'z\n' })
    const red = r.push({ FAIL: 'biome' }, 'HEAD:refs/heads/sdk')
    expect(red.code).not.toBe(0)
    expect(red.err).toContain('gate: REFUSED: lint failed')
  })

  it('a light run whose bridge tests fail refuses the push', () => {
    const r = setup()
    r.install()
    r.change({ 'apps/bridge/test/x.test.ts': 'y\n' })
    const p = r.push({ FAIL: 'bun' }, 'HEAD:refs/heads/sdk')
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('gate: REFUSED: tests (1 bridge files')
    expect(r.git(r.origin, 'rev-parse', '--verify', '-q', 'refs/heads/sdk').status).not.toBe(0) // it did not get there
  })
})

describe('pre-push hook: a plain `git push` gates with the fast gate, as gate.sh --push does', () => {
  // a value the generic list flags, built at run time so this file holds nothing the scan would flag
  const HIT = ['/Us', 'ers/', 'jordan'].join('')
  /** setup() with the fast gate's files on main already (a change to them is itself a gate input), the hook installed, and
   * a bun stand-in that also writes down the list of bridge test files it was handed. */
  const fastSetup = () => {
    const r = setup()
    r.change({
      'scripts/gate-fast.sh': readFileSync(join(here, 'gate-fast.sh'), 'utf8'),
      'scripts/gate-fast-keepout.txt': readFileSync(join(here, 'gate-fast-keepout.txt'), 'utf8'),
      'scripts/gate-inputs.txt': readFileSync(join(here, 'gate-inputs.txt'), 'utf8'),
      'docs/protected-paths.txt': 'apps/bridge/src/keys.ts\n',
      'apps/bridge/src/x.ts': 'export const x = 1\n',
      'apps/bridge/test/x.test.ts': "import { x } from '../src/x.ts'\n",
    })
    r.ok(r.clone, 'push', '-q', 'origin', 'HEAD:main') // before the install: no hook
    r.install()
    r.stub(
      join(r.T, 'bin', 'bun'),
      'case "$1" in --version) echo 1.4.4; exit 0 ;; -e) echo 3.45.0; exit 0 ;; esac; echo "bun $*" >> "$CALLS"; for a in "$@"; do [ -f "$a" ] && cat "$a" >> "$CALLS"; done; exit 0',
    )
    return r
  }

  it('the same fallback rules as gate.sh --fast: a gate input, or a keep-out path, runs the full gate and says why', () => {
    for (const [file, why] of [
      ['scripts/new-tool.sh', 'scripts/new-tool.sh is a gate input'],
      ['packages/protocol/src/x.ts', 'packages/protocol/src/x.ts is on the keep-out list'],
    ]) {
      const r = fastSetup()
      r.change({ [file]: 'y\n' })
      const p = r.push()
      expect(p.code, p.err).toBe(0)
      expect(p.err).toContain(`gate: full gate, not the fast one: ${why}`)
      expect(p.err).not.toContain('gate: fast gate:')
    }
  })

  it('a new branch is measured from its merge base with origin/main: every commit on it counts', () => {
    const r = fastSetup()
    r.change({ 'apps/bridge/src/x.ts': 'export const x = 4\n' })
    r.change({ 'docs/a.md': 'more\n' })
    const p = r.push({}, 'HEAD:refs/heads/brand-new')
    expect(p.code, p.err).toBe(0)
    expect(p.err).toContain('gate: fast gate:')
    expect(r.calls()).toContain('test/x.test.ts') // the first commit's file, two commits back
  })

  it('a hit in a commit of the push still stops a fast push', () => {
    const r = fastSetup()
    r.change({ 'docs/a.md': `write to ${HIT}/x\n` })
    const p = r.push()
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('docs/a.md:1')
  })
})
