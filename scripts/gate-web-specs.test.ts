// A change's own web browser specs (apps/web/test/**/*.spec.ts) run in the gate on every Playwright project they belong to
// (apps/web/playwright.config.ts): the fast gate runs the changed spec files themselves, the planned gate also runs its own specs
// on iphone too. The plan prints the projects on stderr ("web projects: <spec> -> <projects>"); stdout stays the plan the other
// tests pin. Every --plan here goes through both counts (bash and node), which must agree or the gate refuses.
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
  writeFileSync,
} from 'node:fs'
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

const CACHE = mkdtempSync(join(tmpdir(), 'gate-web-cache-'))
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
const SPEC = 'apps/web/test/threads/x.spec.ts'

function repo() {
  const T = mkdtempSync(join(tmpdir(), 'gate-web-'))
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
    'denylist.generic.txt',
  ])
    cpSync(join(here, f), join(T, 'scripts', f))
  cpSync(join(here, 'gate'), join(T, 'scripts/gate'), { recursive: true })
  put('docs/protected-paths.txt', 'apps/bridge/src/keys.ts\n')
  put('docs/a.md')
  put('apps/web/playwright.config.ts', 'export default {}\n')
  put('apps/web/test/threads/threads.spec.ts') // the smoke set
  put('apps/web/test/threads/old.spec.ts')
  put('apps/web/test/cards/permission-sheet.spec.ts')
  put('apps/web/src/a.ts')
  put('apps/web/src/features/threads/Thread.tsx')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  const commit = (files: Record<string, string | null>) => {
    for (const [f, t] of Object.entries(files)) {
      if (t === null) git('rm', '-q', f)
      else put(f, t)
    }
    git('add', '-A')
    git('commit', '-qm', 'change')
  }
  const plan = (...a: string[]) => {
    const r = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', base, ...a], { cwd: T, env, encoding: 'utf8' })
    expect(r.stderr).not.toContain('plan-check:') // the second count agreed
    expect(r.status, r.stderr).toBe(0)
    const projects = r.stderr
      .split('\n')
      .filter((l) => l.startsWith('web projects: '))
      .map((l) => l.slice('web projects: '.length))
    return { lines: r.stdout.trim().split('\n'), projects, err: r.stderr }
  }
  return { T, git, put, commit, plan, base }
}

describe('the fast gate runs the change’s own browser specs on every project that takes them', () => {
  it('a changed spec: web-specs and web-specs-webkit, on the one project that owns it', () => {
    const r = repo()
    r.commit({ [SPEC]: 'y\n' })
    const p = r.plan('--fast')
    expect(p.lines).toEqual([
      'fast',
      ...CHECKS,
      'vitest',
      `\t${SPEC}`,
      'web-specs',
      '\ttest/threads/x.spec.ts',
      'web-specs-webkit',
      '\ttest/threads/x.spec.ts',
    ])
    expect(p.projects).toEqual(['test/threads/x.spec.ts -> iphone'])
  })

  it('the permission sheet spec runs on iphone-se only, the one project whose testMatch names it', () => {
    const r = repo()
    r.commit({ 'apps/web/test/cards/permission-sheet.spec.ts': 'y\n' })
    expect(r.plan('--fast').projects).toEqual(['test/cards/permission-sheet.spec.ts -> iphone-se'])
  })

  it('a changed source file, a support file or a helper brings no spec into the fast gate', () => {
    const r = repo()
    r.commit({
      'apps/web/src/a.ts': 'y\n',
      'apps/web/src/features/threads/Thread.tsx': 'y\n',
      'apps/web/test/helpers/fixtures.ts': 'y\n',
      'apps/web/test/threads/support.ts': 'y\n',
    })
    const p = r.plan('--fast')
    expect(p.lines).not.toContain('web-specs')
    expect(p.lines).not.toContain('web-specs-webkit')
    expect(p.projects).toEqual([])
    // the planned gate for the same change does run them
    expect(r.plan().lines).toContain('web-specs')
  })

  it('a deleted spec runs nothing and refuses nothing', () => {
    const r = repo()
    r.commit({ 'apps/web/test/threads/old.spec.ts': null })
    const p = r.plan('--fast')
    expect(p.lines[0]).toBe('fast')
    expect(p.lines).not.toContain('web-specs')
    expect(p.projects).toEqual([])
  })

  it('a spec beside a bridge change: both run, the bridge by import, the spec itself', () => {
    const r = repo()
    r.put('apps/bridge/src/b.ts', 'export const b = 1\n')
    r.put('apps/bridge/test/b.test.ts', "import { b } from '../src/b.ts'\n")
    r.git('add', '-A')
    r.git('commit', '-qm', 'bridge')
    const base = r.git('rev-parse', 'HEAD')
    r.commit({ 'apps/bridge/src/b.ts': 'export const b = 2\n', [SPEC]: 'y\n' })
    const q = spawnSync('bash', ['scripts/gate.sh', '--plan', '--fast', '--base', base], {
      cwd: r.T,
      env,
      encoding: 'utf8',
    })
    expect(q.stderr).not.toContain('plan-check:')
    expect(q.stdout).toContain('bun\n\tapps/bridge/test/b.test.ts')
    expect(q.stdout).toContain('web-specs\n\ttest/threads/x.spec.ts')
  })

  it('more changed specs than WEB_SPECS_MAX is the full gate: every touched spec on Chromium, WebKit left to CI; never a silent drop', () => {
    const r = repo()
    r.commit({ [SPEC]: 'y\n', 'apps/web/test/threads/y.spec.ts': 'y\n', 'apps/web/test/threads/z.spec.ts': 'y\n' })
    const w = spawnSync('bash', ['scripts/gate.sh', '--plan', '--fast', '--base', r.base], {
      cwd: r.T,
      env: { ...env, WEB_SPECS_MAX: '2' },
      encoding: 'utf8',
    })
    expect(w.stderr).not.toContain('plan-check:')
    expect(w.status).toBe(0)
    expect(w.stdout.split('\n')[0]).toMatch(/^full-gate: it changes 3 browser specs, more than 2 /)
  })

  it('--checks-only plans no browser spec', () => {
    const r = repo()
    r.commit({ [SPEC]: 'y\n' })
    expect(r.plan('--fast', '--checks-only').lines).toEqual([...CHECKS, 'pre-land'])
  })
})

describe('the planned gate runs the change’s own specs on WebKit too', () => {
  it('each spec is planned on its owner: the smoke threads spec on iphone', () => {
    const r = repo()
    r.commit({ [SPEC]: 'y\n' })
    const p = r.plan()
    expect(p.lines).toContain('web-specs-webkit') // the plan's key keeps its name
    expect(p.projects).toEqual(['test/threads/x.spec.ts -> iphone'])
    const s = repo()
    s.commit({ 'apps/web/src/a.ts': 'y\n' }) // shared code: the smoke set
    const smoke = s.plan().projects
    expect(smoke).toContain('test/threads/threads.spec.ts -> iphone') // a phone spec: not on desktop
  })
})

describe('the planned gate: names Playwright would read as patterns', () => {
  it('a spec whose path holds a regular-expression character is refused by name, in the fast and the planned gate', () => {
    for (const name of ['a+b', 'x(1)', 'a[1]', 'a$b', 'a{2}', 'a|b', 'a^b', 'a?b', 'a*b', 'a\\b']) {
      const r = repo()
      const file = `apps/web/test/threads/${name}.spec.ts`
      r.commit({ [file]: 'y\n' })
      for (const extra of [[], ['--fast']]) {
        const q = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', r.base, ...extra], {
          cwd: r.T,
          env,
          encoding: 'utf8',
        })
        expect(q.status, q.stderr).toBe(1)
        expect(q.stderr).toContain('REFUSED')
        expect(q.stderr).toContain(`test/threads/${name}.spec.ts`)
      }
    }
  })

  it('an end-to-end spec with a regular-expression character is refused too (e2e passes its specs to Playwright the same way)', () => {
    const r = repo()
    r.commit({ 'e2e/tests/a(1).spec.ts': 'y\n' })
    const q = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', r.base], { cwd: r.T, env, encoding: 'utf8' })
    expect(q.status, q.stderr).toBe(1)
    expect(q.stderr).toContain('REFUSED')
    expect(q.stderr).toContain('tests/a(1).spec.ts')
  })
})

describe('gate.sh run: the browser step, its checks and the heavy lock', () => {
  /** A repo whose gate can reach the suites: stand-in tools, a fake Playwright with the browsers named by `have`. */
  function runnable(have: { chromium: boolean; webkit: boolean }, opts: { passThrough?: boolean; pnpm?: string } = {}) {
    const r = repo()
    r.put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
    chmodSync(join(r.T, 'node_modules/.bin/biome'), 0o755)
    const bin = join(r.T, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'pnpm'), opts.pnpm ?? '#!/bin/sh\necho "pnpm $*" >> "$0.log"\nexit 0\n', { mode: 0o755 })
    // refusing (exit 75, the lock was not had), or a stand-in that takes the slot for free and really runs the inner gate
    r.put(
      'scripts/heavy-lock.sh',
      opts.passThrough
        ? 'echo "lock: $*" >> "$(dirname "$0")/../lock.log"\ncase "$1" in\n  run) shift; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\n  held) exit 1 ;;\nesac\nexit 0\n'
        : 'echo called > "$(dirname "$0")/../lock.log"\nexit 75\n',
    )
    r.put('apps/web/node_modules/@playwright/test/package.json', '{"name":"@playwright/test","main":"index.js"}\n')
    r.put(
      'apps/web/node_modules/@playwright/test/index.js',
      `exports.chromium = { executablePath: () => ${have.chromium ? "'/bin/sh'" : "'/nonexistent/chromium'"} }\n` +
        `exports.webkit = { executablePath: () => ${have.webkit ? "'/bin/sh'" : "'/nonexistent/webkit'"} }\n`,
    )
    r.put('.gitignore', 'node_modules\nbin\nlock.log\n')
    r.git('add', '-A')
    r.git('commit', '-qm', 'tools')
    const base = r.git('rev-parse', 'HEAD')
    // PATH without any real bun. A folder that holds a real bun is not dropped (on Arch that is /usr/bin, with bash and git in it):
    // it is replaced by a folder of links to everything in it but bun, as gate.test.ts does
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
    const gate = (...a: string[]) =>
      spawnSync('bash', ['scripts/gate.sh', '--fast', '--base', base, ...a], {
        cwd: r.T,
        env: { ...env, PATH: path },
        encoding: 'utf8',
      })
    const full = (extra: Record<string, string>) =>
      spawnSync('bash', ['scripts/gate.sh', '--base', base], {
        cwd: r.T,
        env: { ...env, PATH: path, ...extra },
        encoding: 'utf8',
      })
    return { ...r, base, gate, full, lock: join(r.T, 'lock.log'), pnpmLog: join(bin, 'pnpm.log') }
  }

  it('a fast gate with a spec takes the heavy lock (here refused it); one with no spec never calls it', () => {
    const r = runnable({ chromium: true, webkit: true })
    r.commit({ [SPEC]: 'y\n' })
    const p = r.gate()
    expect(p.status).toBe(1)
    expect(p.stderr).toContain('the tests could not get the heavy lock')
    expect(existsSync(r.lock)).toBe(true)
    const q = runnable({ chromium: true, webkit: true })
    q.commit({ 'apps/web/src/a.ts': 'y\n' })
    const g = q.gate()
    expect(g.status, g.stderr).toBe(0)
    expect(g.stderr).toContain('no heavy lock')
    expect(existsSync(q.lock)).toBe(false)
  })

  it('a missing Chromium or WebKit skips the web specs with one line and runs the rest: browser tests are not required', () => {
    const noChromium = runnable({ chromium: false, webkit: true })
    noChromium.commit({ [SPEC]: 'y\n' })
    const a = noChromium.gate()
    expect(a.status, a.stderr).toBe(0)
    expect(a.stderr.match(/browser specs skipped/g)).toHaveLength(1)
    expect(a.stderr).toContain("gate: browser specs skipped: the web app's Playwright or its Chromium is not installed")
    expect(a.stderr).not.toContain('REFUSED')
    const aLog = readFileSync(noChromium.pnpmLog, 'utf8')
    expect(aLog).not.toContain('playwright') // no browser started
    expect(aLog).toContain('pnpm') // the other steps still ran
    const noWebkit = runnable({ chromium: true, webkit: false })
    noWebkit.commit({ [SPEC]: 'y\n' })
    const b = noWebkit.gate()
    expect(b.status, b.stderr).toBe(0)
    expect(b.stderr).toContain("gate: browser specs skipped: the web app's WebKit is not installed")
    expect(readFileSync(noWebkit.pnpmLog, 'utf8')).not.toContain('playwright')
  })

  it('a probe that errors is a refusal, not a skip; a missing module is a skip', () => {
    const idx = 'apps/web/node_modules/@playwright/test/index.js'
    const broken = runnable({ chromium: true, webkit: true })
    broken.put(idx, "throw new Error('half-done install')\n") // require throws, but not MODULE_NOT_FOUND
    broken.commit({ [SPEC]: 'y\n' })
    const a = broken.gate()
    expect(a.status).toBe(1)
    expect(a.stderr).toContain('gate: REFUSED: could not tell whether Playwright')
    expect(a.stderr).not.toContain('specs skipped')
    expect(existsSync(broken.pnpmLog)).toBe(false)
    const absent = runnable({ chromium: true, webkit: true })
    rmSync(join(absent.T, 'apps/web/node_modules/@playwright'), { recursive: true })
    absent.commit({ [SPEC]: 'y\n' })
    const b = absent.gate()
    expect(b.status, b.stderr).toBe(0)
    expect(b.stderr).toContain('browser specs skipped')
  })

  /** The `playwright test` command lines the gate ran, as the stand-in pnpm logged them. */
  const playwrightCalls = (log: string) =>
    (existsSync(log) ? readFileSync(log, 'utf8') : '')
      .split('\n')
      .filter((l) => l.startsWith('pnpm exec playwright test'))

  it(
    'over the spec cap the Chromium run gets the full-set time limit; at the cap it keeps the planned one',
    () => {
      // a stand-in playwright that takes 3 s: past a 1 s planned limit, well inside a 60 s full-set limit
      // timing-ok: the run time against the time limit is the behaviour under test
      const slow = '#!/bin/sh\necho "pnpm $*" >> "$0.log"\ncase "$*" in *playwright*) sleep 3 ;; esac\nexit 0\n'
      const limits = { WEB_SPECS_LIMIT: '1', WEB_SPECS_FULL_LIMIT: '60' }
      const files = {
        [SPEC]: 'y\n',
        'apps/web/test/threads/y.spec.ts': 'y\n',
        'apps/web/test/threads/z.spec.ts': 'y\n',
      }
      const over = runnable({ chromium: true, webkit: true }, { passThrough: true, pnpm: slow })
      over.commit(files)
      const o = over.full({ ...limits, WEB_SPECS_MAX: '2' }) // 3 specs: over the cap
      expect(o.stderr).not.toContain('WEB_SPECS_LIMIT')
      expect(o.stderr).toContain('tests (web browser specs, Chromium) ok')
      const at = runnable({ chromium: true, webkit: true }, { passThrough: true, pnpm: slow })
      at.commit(files)
      const a = at.full({ ...limits, WEB_SPECS_MAX: '3' }) // exactly at the cap: the planned limit
      expect(a.stderr).toContain('the web browser specs were stopped after 1 s (WEB_SPECS_LIMIT)')
    },
    scaled(120_000),
  )

  it('the real run (a lock that passes through): one run: desktop, iphone and iphone-se, every named spec', () => {
    const r = runnable({ chromium: true, webkit: true }, { passThrough: true })
    r.commit({
      'apps/web/src/a.ts': 'y\n', // shared code: the planned gate would add the smoke set; the fast gate inside the lock must not
      [SPEC]: 'y\n',
      'apps/web/test/cards/permission-sheet.spec.ts': 'y\n',
    })
    const p = r.gate()
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain('gate: passed')
    expect(readFileSync(r.lock, 'utf8')).toContain('lock: run gate') // the inner gate really ran inside the lock
    expect(p.stderr).toContain('tests (web browser specs, Chromium)')
    const files = 'test/cards/permission-sheet.spec.ts test/threads/x.spec.ts'
    expect(playwrightCalls(r.pnpmLog)).toEqual([
      `pnpm exec playwright test --project=desktop --project=iphone --project=iphone-se --forbid-only --workers=2 ${files}`,
    ])
    // the plan said the same projects the run used (the same change, in a repo without the stand-in tools)
    const same = repo()
    same.commit({
      'apps/web/src/a.ts': 'y\n',
      [SPEC]: 'y\n',
      'apps/web/test/cards/permission-sheet.spec.ts': 'y\n',
    })
    expect(same.plan('--fast').projects).toEqual([
      'test/cards/permission-sheet.spec.ts -> iphone-se',
      'test/threads/x.spec.ts -> iphone',
    ])
  })

  it('one run names all three projects, each spec landing on its owner', () => {
    const r = runnable({ chromium: true, webkit: true }, { passThrough: true })
    r.commit({ [SPEC]: 'y\n' })
    expect(r.gate().status).toBe(0)
    expect(playwrightCalls(r.pnpmLog)).toEqual([
      'pnpm exec playwright test --project=desktop --project=iphone --project=iphone-se --forbid-only --workers=2 test/threads/x.spec.ts',
    ])
  })

  it('a failing WebKit run fails the outer gate, which never says passed', () => {
    const pnpm = '#!/bin/sh\necho "pnpm $*" >> "$0.log"\ncase "$*" in *--project=iphone*) exit 1 ;; esac\nexit 0\n'
    const r = runnable({ chromium: true, webkit: true }, { passThrough: true, pnpm })
    r.commit({ [SPEC]: 'y\n' })
    const p = r.gate()
    expect(p.status).not.toBe(0)
    expect(p.stderr).toContain('REFUSED')
    expect(p.stderr).not.toContain('gate: passed')
    expect(playwrightCalls(r.pnpmLog)).toHaveLength(1) // the one run was reached, and failed
  })

  it('no web step can pass having run zero tests: one run, all three projects, no --pass-with-no-tests', () => {
    const src = readFileSync(join(here, 'gate.sh'), 'utf8')
    expect(src).toContain('web_specs_run "$WEB_LIMIT" desktop iphone iphone-se --')
    expect(src).not.toContain('--pass-with-no-tests') // a spec no project owns, or a lane with nothing in it, is an error
    expect(src).not.toContain('WK_PROJECTS') // no second step that could be left empty
  })

  it('--full and a change over the cap run every project in full: no file list, or every touched spec, three projects', () => {
    const files = {
      [SPEC]: 'y\n',
      'apps/web/test/threads/y.spec.ts': 'y\n',
      'apps/web/test/threads/z.spec.ts': 'y\n',
    }
    const over = runnable({ chromium: true, webkit: true }, { passThrough: true })
    over.commit(files)
    expect(over.full({ WEB_SPECS_MAX: '2' }).status).toBe(0) // 3 specs: over the cap
    expect(playwrightCalls(over.pnpmLog)).toEqual([
      'pnpm exec playwright test --project=desktop --project=iphone --project=iphone-se --forbid-only --workers=2 test/threads/x.spec.ts test/threads/y.spec.ts test/threads/z.spec.ts',
    ])
    const all = readFileSync(join(here, 'gate.sh'), 'utf8')
    expect(all).toContain('[ "$WEB_ALL" = 1 ] || uniq_into WEB_RUN') // --full: WEB_RUN stays empty, so no file argument
  })

  it('web_spec_project (plan.sh) names, for every spec in the tree, the project the config gives it', () => {
    const cfg = readFileSync(join(here, '../apps/web/playwright.config.ts'), 'utf8')
    const list = /const DESKTOP_SPECS = \[([\s\S]*?)\n\]/.exec(cfg)?.[1] ?? ''
    const globs = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1] as string)
    expect(globs.length).toBeGreaterThan(5)
    const toRe = (g: string) =>
      new RegExp(
        `${g
          .replace(/[.+^$()|[\]\\]/g, '\\$&')
          .replace(/\*\*\//g, '(?:.*/)?')
          .replace(/\*/g, '[^/]*')
          .replace(/\{([^}]*)\}/g, (_, a: string) => `(?:${a.split(',').join('|')})`)}$`,
      )
    const res = globs.map(toRe)
    const fn = spawnSync('sed', ['-n', '/^web_spec_project()/,/^}/p', join(here, 'gate/plan.sh')], {
      encoding: 'utf8',
    }).stdout
    expect(fn).toContain('web_spec_project()')
    const webTest = join(here, '../apps/web/test')
    const specs: string[] = []
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name))
        else if (e.name.endsWith('.spec.ts')) specs.push(`test/${join(d, e.name).slice(webTest.length + 1)}`)
      }
    }
    walk(webTest)
    expect(specs.length).toBeGreaterThan(50)
    const script = `${fn}\nfor s in "$@"; do web_spec_project "$s"; done`
    const got = spawnSync('bash', ['-c', script, 'x', ...specs], { encoding: 'utf8' })
      .stdout.trim()
      .split('\n')
    const want = specs.map((sp) =>
      sp.endsWith('cards/permission-sheet.spec.ts')
        ? 'iphone-se'
        : res.some((re) => re.test(sp))
          ? 'desktop'
          : 'iphone',
    )
    expect(got).toEqual(want)
  })

  it("the project names and match rules the gate uses are the playwright config's: iphone-se's one spec", () => {
    const cfg = readFileSync(join(here, '../apps/web/playwright.config.ts'), 'utf8')
    for (const name of ['iphone', 'iphone-se', 'desktop']) expect(cfg).toContain(`name: '${name}'`)
    expect(cfg).not.toContain("name: 'pixel'") // the Pixel project is gone; a gate step naming it would fail
    expect(cfg).toContain("testMatch: '**/cards/permission-sheet.spec.ts'") // iphone-se takes only this one
  })
})
