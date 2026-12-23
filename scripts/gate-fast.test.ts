// gate-reads: apps/bridge/test/*.test.ts
// scripts/gate.sh --fast: the pre-push gate that CI backs up. Of the bridge tests it runs the changed ones, the ones whose own
// quoted relative paths name a changed bridge file (direct importers only), and the guards that read it; no browser, e2e or
// old-client step at all (browser tests are cut, 2026-12-11). Anything on the keep-out list, or anything the scan cannot follow, runs the full gate
// and says why. Every --plan here also goes through the node second count, which must agree or the gate refuses.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

const CHECKS = ['typecheck', 'lint', 'notices', 'personal', 'size', 'retries', 'timing']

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

/** The first line of a --plan --fast: "fast", or "full-gate: <why>". */
const choice = (r: ReturnType<typeof repo>, files: Record<string, string>) => {
  r.commit(files)
  return r.plan('--fast').lines[0]
}

describe('gate.sh --fast: which bridge tests it picks', () => {
  it('a changed bridge module runs the tests that import it themselves, and not one more step', () => {
    const r = repo()
    r.commit({ 'apps/bridge/src/b.ts': 'export const b = 2\n' })
    expect(r.plan('--fast').lines).toEqual(['fast', ...CHECKS, 'bun', '\tapps/bridge/test/b.test.ts'])
    // the planned gate, for the same change, runs the whole suite
    expect(r.plan().lines).toEqual([...CHECKS, 'bun-all'])
  })
})

describe('gate.sh --fast falls back to the full gate, and says why', () => {
  const cases: [string, Record<string, string>, string][] = [
    ['a gate input', { 'scripts/new-tool.sh': '#\n' }, 'is a gate input'],
    ['a package.json', { 'apps/bridge/package.json': '{}\n' }, 'is a gate input'],
    ['a lock file', { 'apps/x/bun.lock': 'x\n' }, 'keep-out list'],
    ['a root package-lock.json', { 'package-lock.json': '{}\n' }, 'keep-out list'],
    ['an apps/web package-lock.json', { 'apps/web/package-lock.json': '{}\n' }, 'keep-out list'],
    ['a package-lock.json deeper in Nyx', { 'apps/nyx/web/x/package-lock.json': '{}\n' }, 'keep-out list'],
    ['a look-alike of the Nyx folder', { 'apps/nyx2/package-lock.json': '{}\n' }, 'keep-out list'],
    ['a tsconfig', { 'apps/web/tsconfig.json': '{}\n' }, 'is a gate input'],
    ['the protocol', { 'packages/protocol/src/frames.ts': 'x\n' }, 'keep-out list'],
    ['a bridge guard', { 'apps/bridge/src/guards/hook.ts': 'x\n' }, 'keep-out list'],
    ['a Mac guard', { 'apps/desktop/Sources/TalosDesktopCore/KeyGuard.swift': 'x\n' }, 'keep-out list'],
    ['the plugin hook', { 'plugins/talos-app-mod/hooks/lib/x.ts': 'x\n' }, 'keep-out list'],
    ['relay auth', { 'apps/relay/src/auth/core.ts': 'x\n' }, 'keep-out list'],
    ['the bug inbox', { 'apps/relay/src/core/bug-reports.ts': 'x\n' }, 'keep-out list'],
    ['the body guard', { 'apps/relay/src/core/body-guard.ts': 'x\n' }, 'keep-out list'],
    ['the pairing path', { 'apps/bridge/src/enroll-cli.ts': 'x\n' }, 'keep-out list'],
    ['a protected path', { 'apps/bridge/src/keys.ts': 'x\n' }, 'protected path'],
    ['a protected folder', { 'apps/web/src/lib/sec/x/y.ts': 'x\n' }, 'protected path'],
    ['bridge data', { 'apps/bridge/src/data/table.json': '{"a":1}\n' }, 'no import names'],
    ['the bridge outside src and test', { 'apps/bridge/test-contract/a.ts': 'x\n' }, 'outside apps/bridge/src'],
    ['what the bridge reads elsewhere', { 'packages/testkit/src/fake.ts': 'x\n' }, 'the import scan does not follow'],
    ['a module the preload loads', { 'apps/bridge/src/platform.ts': 'export const p = 2\n' }, 'test preload'],
  ]
  it.each(cases)('%s', (_name, files, why) => {
    const r = repo()
    const c = choice(r, files)
    expect(c.startsWith('full-gate: '), c).toBe(true)
    expect(c).toContain(why)
    // and the plan is the full gate's own, step for step
    const full = r.plan().lines
    expect(r.plan('--fast').lines.slice(1)).toEqual(full)
  })

  it('a keep-out list missing or empty at the base is never read as an empty list', () => {
    for (const [what, text] of [
      ['missing', null],
      ['empty', '# only a comment\n\n'],
    ] as const) {
      const r = repo()
      if (text === null) rmSync(join(r.T, 'scripts/gate-fast-keepout.txt'))
      else r.put('scripts/gate-fast-keepout.txt', text)
      r.git('add', '-A')
      r.git('commit', '-qm', 'list')
      const base = r.git('rev-parse', 'HEAD')
      r.commit({ 'apps/bridge/src/b.ts': 'export const b = 6\n' })
      const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--fast', '--base', base], {
        cwd: r.T,
        env,
        encoding: 'utf8',
      })
      expect(p.stderr, what).not.toContain('plan-check:')
      expect(p.stdout.split('\n')[0], what).toBe(
        'full-gate: scripts/gate-fast-keepout.txt is missing or empty at the base, so the keep-out list cannot be read',
      )
    }
  })

  it("the lists are the base's: a change that empties the keep-out list is still kept out by it", () => {
    const r = repo()
    // (a change to the list is a gate input too: here the protocol file sorts first, so its own reason is the one given)
    r.commit({ 'packages/protocol/src/frames.ts': 'x\n', 'scripts/gate-fast-keepout.txt': '# none\n' })
    expect(r.plan('--fast').lines[0]).toBe(
      'full-gate: packages/protocol/src/frames.ts is on the keep-out list (scripts/gate-fast-keepout.txt)',
    )
  })

  it("gate-inputs.txt and the protected paths are the base's too", () => {
    const r = repo()
    const inputs = readFileSync(join(r.T, 'scripts/gate-inputs.txt'), 'utf8').replace('^scripts/\n', '')
    r.commit({ 'scripts/gate-inputs.txt': inputs, 'scripts/aaa.sh': 'x\n' })
    expect(r.plan('--fast').lines[0]).toBe('full-gate: scripts/aaa.sh is a gate input (scripts/gate-inputs.txt)')
    const p = repo()
    p.commit({ 'docs/protected-paths.txt': '# none\n', 'apps/bridge/src/keys.ts': 'x\n' })
    expect(p.plan('--fast').lines[0]).toBe(
      'full-gate: apps/bridge/src/keys.ts is a protected path (docs/protected-paths.txt)',
    )
  })
})

describe('gate.sh --fast: the node second count makes the same choice, or the gate refuses', () => {
  it('a fast plan the shell got wrong is refused', () => {
    const r = repo()
    // the shell's scan made to miss the direct importers: the second count still finds them
    const gate = readFileSync(join(r.T, 'scripts/gate-fast.sh'), 'utf8')
    const broken = gate.replace('names_file "$t" "$f" && bun+=("$t")', ': names_file "$t" "$f"')
    expect(broken).not.toBe(gate)
    r.commit({ 'scripts/gate-fast.sh': broken }) // into the base: the change below is the bridge file only
    r.commit({ 'apps/bridge/src/b.ts': 'export const b = 4\n' })
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--fast', '--base', r.git('rev-parse', 'HEAD~1')], {
      cwd: r.T,
      env,
      encoding: 'utf8',
    })
    expect(p.status).toBe(1)
    expect(p.stderr).toContain('plan-check: BUN is missing apps/bridge/test/b.test.ts')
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

  it('the token-shape scan: the full gate and --checks-only read the whole tree, the fast gate only the lines this change adds', () => {
    const r = setup()
    r.git('rm', '-q', 'docs/old.md') // the old personal-data hit would refuse the full gate first
    // built at run time, so this file holds no whole shape itself
    const old = `key ${['s', 'k-'].join('')}${'a'.repeat(30)}\n`
    r.commit({ 'docs/oldtok.md': old })
    const base = r.git('rev-parse', 'HEAD') // a later --base wins over the one run() passes first
    r.commit({ 'docs/a.md': 'clean words\n' })
    const fast = r.run({}, '--base', base, '--fast')
    expect(fast.status, fast.stderr).toBe(0)
    expect(fast.stderr).toContain('gate: tokens (this change only: the lines it adds) ok')
    for (const mode of [[], ['--checks-only']]) {
      const out = r.run({}, '--base', base, ...mode)
      expect(out.status, mode.join(' ')).toBe(1)
      expect(out.stderr, mode.join(' ')).toContain('gate: REFUSED: tokens failed')
      expect(out.stdout + out.stderr).toContain('docs/oldtok.md:1')
      expect(out.stdout + out.stderr).not.toContain('a'.repeat(30))
    }
    r.commit({ 'docs/b.md': `x\n${['s', 'k-'].join('')}${'b'.repeat(30)}\n` })
    const added = r.run({}, '--base', base, '--fast')
    expect(added.status).toBe(1)
    expect(added.stderr).toContain('gate: REFUSED: tokens (this change only: the lines it adds) failed')
    expect(added.stdout + added.stderr).toContain('docs/b.md:2')
    expect(added.stdout + added.stderr).not.toContain('docs/oldtok.md')
    expect(added.stdout + added.stderr).not.toContain('b'.repeat(30))
  })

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

  it('an edit on disk that is not committed yet is scanned too (the gate checks the files on disk)', () => {
    const r = setup()
    r.commit({ 'docs/a.md': 'clean\n' })
    r.put('docs/a.md', `dirty ${HIT}/x\n`)
    expect(r.run({}, '--fast').status).toBe(1)
  })

  it('a changed link is scanned as a link: an absolute target, or one leading out of the repository, refuses', () => {
    for (const target of ['/opt/shared/cfg', '../../outside']) {
      const r = setup()
      symlinkSync(target, join(r.T, 'docs/conf'))
      r.commit({})
      const p = r.run({}, '--fast')
      expect(p.status, target).toBe(1)
      expect(p.stdout + p.stderr, target).toContain('[symlink] docs/conf')
    }
  })

  it('a relative CHECK_EXTRA_RULES entry is read from the repository, as the full scan reads it', () => {
    const r = setup()
    r.put('rules/extra.txt', '.\t-\tzebra-quartz-value\n')
    r.commit({ '.gitignore': 'node_modules\nbin\nrules\n' })
    const base = r.git('rev-parse', 'HEAD')
    r.commit({ 'docs/a.md': 'a zebra-quartz-value here\n' })
    const p = spawnSync('bash', ['scripts/gate.sh', '--fast', '--base', base], {
      cwd: r.T,
      env: { ...env, PATH: `${r.bin}:${process.env.PATH}`, CHECK_EXTRA_RULES: 'rules/extra.txt' },
      encoding: 'utf8',
    })
    expect(p.status).toBe(1)
    expect(p.stderr).not.toContain('does not exist')
    expect(p.stderr).toContain('gate: REFUSED: personal (this change only')
  })

  it('the private list is a hard stop as before: a value on it refuses the fast gate, and no list says so', () => {
    const r = setup()
    const outside = mkdtempSync(join(tmpdir(), 'gate-fast-list-'))
    dirs.push(outside)
    const list = join(outside, 'private-rules.txt') // outside the repo, as the main checkout's gitignored list is
    writeFileSync(list, '.\t-\tzebra-quartz-value\n')
    r.commit({ 'docs/a.md': 'a zebra-quartz-value here\n' })
    const generic = r.run({}, '--fast')
    expect(generic.status, generic.stderr).toBe(0) // the generic rules alone do not know it
    expect(generic.stderr).toContain('gate: no private list')
    const p = r.run({ CHECK_EXTRA_RULES: list }, '--fast')
    expect(p.status).toBe(1)
    expect(p.stderr).toContain('gate: REFUSED: personal (this change only')
  })

  it('a fast gate that falls back to the full one scans the whole tree, as before', () => {
    const r = setup()
    r.commit({ 'scripts/tool.sh': 'echo\n' }) // a gate input: the full gate
    const p = r.run({}, '--fast')
    expect(p.stderr).toContain('full gate, not the fast one')
    expect(p.status).toBe(1)
    expect(p.stderr).toContain('gate: REFUSED: personal failed')
  })
})

describe('gate.sh plans every test that reads a changed file (90eda966 and bc69061a went red on main with tests no gate planned)', () => {
  const root = join(here, '..')
  const real = (f: string) => readFileSync(join(root, f), 'utf8')
  // the plan for what changed after `base` (the commit of the tests), through both counts
  const planAfter = (r: ReturnType<typeof repo>, base: string, ...a: string[]) => {
    const p = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', base, ...a], {
      cwd: r.T,
      env,
      encoding: 'utf8',
    })
    expect(p.stderr).not.toContain('plan-check:')
    expect(p.status, p.stderr).toBe(0)
    return p.stdout.trim().split('\n')
  }
  // the repository's own tests in the temp repo: what each marks is what is checked
  const withTests = (files: string[]) => {
    const r = repo()
    for (const f of files) r.put(f, real(f))
    r.git('add', '-A')
    r.git('commit', '-qm', 'tests')
    return { r, base: r.git('rev-parse', 'HEAD') }
  }
  // the names are put together here, so no test file's name is written out whole in this file: a test that names another
  // test file is planned whenever that one changes (this one would run on every change to the readers below)
  const tests = (dir: string, ...names: string[]) => names.map((n) => `${dir}/${n}.test.ts`)
  const CORE = tests('scripts', 'install-bughunt', 'root-install', 'uninstall-bughunt')
  const AUTH_TEST = `apps/relay/test/auth/${['enroll', 'session'].join('-')}.test.ts`

  it('touching scripts/install-foo.sh runs the core installer tests, and not the rest of root-install*', () => {
    const { r, base } = withTests([...CORE, ...tests('scripts', 'root-install-v1', 'kit-tests')])
    r.commit({ 'scripts/install-foo.sh': '#!/bin/sh\n' })
    // and the same tests once more with a corepack pnpm first on PATH (KIT-8: a harness fault only a corepack pnpm shows)
    expect(planAfter(r, base)).toEqual([...CHECKS, 'vitest', ...CORE.map((t) => `\t${t}`), 'corepack-install'])
    const fast = planAfter(r, base, '--fast')
    expect(fast[0]).toMatch(/^full-gate: .*gate input/)
    expect(fast).toEqual(expect.arrayContaining([...CORE.map((t) => `\t${t}`), 'corepack-install']))
  })
})
