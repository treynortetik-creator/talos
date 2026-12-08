// A push of refs/heads/burn, for real: a temp repo, a bare origin with main and burn, a real `git push` through the real pre-push
// hook. burn gets the personal-data check of its commits and the checks-only step, never the heavy-lock gate (gate.sh --fast).
// gate.sh is a stand-in that writes down its arguments, and scripts/heavy-lock.sh a stand-in that leaves a mark when it runs.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
vi.setConfig({ testTimeout: scaled(90_000), hookTimeout: scaled(90_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
}, 60_000)

const put = (root: string, f: string, t = 'x\n') => {
  mkdirSync(dirname(join(root, f)), { recursive: true })
  writeFileSync(join(root, f), t)
}

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'talos-pp-burn-'))
  dirs.push(T)
  const clone = join(T, 'clone')
  const other = join(T, 'other')
  const list = join(T, 'private-list.txt')
  writeFileSync(list, '# none\n')
  const env = gateTestEnv({
    TALOS_MACHINE: 'cyclops',
    TALOS_CI_CACHE: join(T, 'cache'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  })
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, env, encoding: 'utf8' })
  const ok = (cwd: string, ...a: string[]) => {
    const r = git(cwd, ...a)
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const scripts = (dir: string) => {
    for (const f of [
      'pre-push.sh',
      'gate.sh',
      'talos-machine.sh',
      'path-fold.sh',
      'install-hooks.sh',
      'check-no-personal.sh',
      'denylist.generic.txt',
      'gate-inputs.txt',
      'gate-wide-inputs.txt',
    ]) {
      mkdirSync(join(dir, 'scripts'), { recursive: true })
      cpSync(join(here, f), join(dir, 'scripts', f))
    }
    cpSync(join(here, 'gate'), join(dir, 'scripts/gate'), { recursive: true })
    cpSync(join(repoRoot, '.githooks'), join(dir, '.githooks'), { recursive: true })
  }
  const commit = (dir: string, files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) put(dir, f, t)
    ok(dir, 'add', '-A')
    ok(dir, 'commit', '-qm', 'change')
  }
  mkdirSync(clone)
  ok(clone, 'init', '-q', '-b', 'main')
  scripts(clone)
  put(clone, 'apps/web/src/a.ts')
  put(clone, '.gitignore', 'node_modules\n')
  ok(clone, 'add', '-A')
  ok(clone, 'commit', '-qm', 'base')
  const origin = join(T, 'origin.git')
  ok(T, 'clone', '-q', '--bare', clone, origin)
  ok(T, 'clone', '-q', origin, other)
  // burn: ahead of main with a merge commit of its own, pushed past the hook (burn holds commits main lacks)
  ok(other, 'checkout', '-q', '-b', 'burn')
  commit(other, { 'apps/web/src/b1.ts': 'b\n' })
  ok(other, 'checkout', '-q', '-b', 'side')
  commit(other, { 'apps/web/src/b2.ts': 's\n' })
  ok(other, 'checkout', '-q', 'burn')
  ok(other, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
  ok(other, 'push', '-q', '--no-verify', 'origin', 'burn')
  scripts(other)
  const mark = join(T, 'heavy-lock-ran')
  const stubs = () => {
    writeFileSync(join(other, 'scripts/gate.sh'), '#!/bin/sh\necho "GATE-ARGS $*" >&2\nexit 0\n')
    // the mark's path comes from the environment: these stubs are committed, and a sandbox under a home folder is personal data
    writeFileSync(join(other, 'scripts/heavy-lock.sh'), '#!/bin/sh\necho ran > "$PP_BURN_MARK"\nexit 0\n')
    chmodSync(join(other, 'scripts/heavy-lock.sh'), 0o755)
  }
  stubs()
  spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: other, env, encoding: 'utf8' })
  const hook = { ...env, CHECK_EXTRA_RULES: list, PP_BURN_MARK: mark }
  ok(other, 'checkout', '-q', 'burn')
  /** a new commit on burn in `other`, then a push of HEAD to `ref` (and any `more` refspecs) through the hook */
  const push = (ref: string, more: string[] = []) =>
    spawnSync('git', ['push', '-q', 'origin', `HEAD:refs/heads/${ref}`, ...more], {
      cwd: other,
      env: hook,
      encoding: 'utf8',
    })
  /** the hook alone, fed one new ref line as git would (a push of burn/x cannot reach this origin: it holds a branch named burn) */
  const feed = (ref: string) =>
    spawnSync('bash', ['scripts/pre-push.sh', 'origin', origin], {
      cwd: other,
      env: hook,
      encoding: 'utf8',
      input: `refs/heads/${ref} ${ok(other, 'rev-parse', 'HEAD')} refs/heads/${ref} ${'0'.repeat(40)}\n`,
    })
  /** the hook alone for burn, as a push by URL: no refs/remotes/<url>/main here, and the remote's burn is the old ref */
  const feedByUrl = (oldSha: string) =>
    spawnSync('bash', ['scripts/pre-push.sh', origin, origin], {
      cwd: other,
      env: hook,
      encoding: 'utf8',
      input: `refs/heads/burn ${ok(other, 'rev-parse', 'HEAD')} refs/heads/burn ${oldSha}\n`,
    })
  return { other, ok, commit, push, feed, feedByUrl, ranHeavyLock: () => existsSync(mark) }
}

const mail = `mail ${['jo.smith', '@', 'gmail.com'].join('')}\n`

describe('a push of refs/heads/burn', () => {
  it('runs the personal-data check and gate.sh --checks-only, never the fast gate or the heavy lock', () => {
    const r = setup()
    r.commit(r.other, { 'apps/web/src/b3.ts': 'c\n' })
    const p = r.push('burn')
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain('GATE-ARGS --checks-only')
    expect(p.stderr).not.toContain('--fast')
    expect(p.stderr).not.toContain('--base')
    expect(p.stderr).toContain('personal-data check passed')
    expect(r.ranHeavyLock()).toBe(false)
  })

  it('is refused for personal data in a commit it holds that main lacks', () => {
    const r = setup()
    r.commit(r.other, { 'docs/n.md': mail })
    const p = r.push('burn')
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('the personal-data check failed')
    expect(p.stderr).not.toContain('GATE-ARGS')
  })

  it('is refused when the checks-only step fails', () => {
    const r = setup()
    r.commit(r.other, { 'apps/web/src/b3.ts': 'c\n' })
    writeFileSync(join(r.other, 'scripts/gate.sh'), '#!/bin/sh\necho "checks red" >&2\nexit 1\n')
    r.ok(r.other, 'commit', '-qam', 'red gate stub')
    const p = r.push('burn')
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('checks red')
  })
})

describe('only the exact ref refs/heads/burn is carved out', () => {
  for (const ref of ['burn-x', 'burn/x']) {
    it(`${ref} takes the normal path (the fast gate)`, () => {
      const r = setup()
      r.commit(r.other, { 'apps/web/src/b3.ts': 'c\n' })
      const p = r.feed(ref)
      expect(p.status, p.stderr).toBe(0)
      expect(p.stderr).toContain('GATE-ARGS --base')
      expect(p.stderr).toContain('--fast')
      expect(p.stderr).not.toContain('--checks-only')
    })
  }

  it('a push of burn beside another branch is refused, and the other branch is not pushed either', () => {
    const r = setup()
    r.commit(r.other, { 'apps/web/src/b3.ts': 'c\n' })
    r.ok(r.other, 'checkout', '-q', '-b', 'feature-y')
    r.commit(r.other, { 'apps/web/src/y.ts': 'y\n' }) // another sha than burn's tip
    const p = r.push('burn', ['feature-y:refs/heads/feature/y'])
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('push burn on its own')
    expect(p.stderr).not.toContain('GATE-ARGS')
    expect(r.ok(r.other, 'ls-remote', 'origin', 'refs/heads/feature/y')).toBe('')
  })

  it('a push of burn beside another branch with personal data is refused too', () => {
    const r = setup()
    r.commit(r.other, { 'docs/n.md': mail })
    r.ok(r.other, 'checkout', '-q', '-b', 'feature-y')
    r.commit(r.other, { 'apps/web/src/y.ts': 'y\n' })
    const p = r.push('burn', ['feature-y:refs/heads/feature/y'])
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('push burn on its own')
  })
})

describe('a push of burn with no remote main here', () => {
  it('scans every commit: personal data added in a middle commit and removed later is refused', () => {
    const r = setup()
    const old = r.ok(r.other, 'rev-parse', 'HEAD')
    r.commit(r.other, { 'docs/n.md': mail })
    r.commit(r.other, { 'docs/n.md': 'clean\n' })
    const p = r.feedByUrl(old)
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('the personal-data check failed')
    expect(p.stderr).not.toContain('GATE-ARGS')
  })

  it('a clean range passes to checks-only', () => {
    const r = setup()
    const old = r.ok(r.other, 'rev-parse', 'HEAD')
    r.commit(r.other, { 'apps/web/src/b3.ts': 'c\n' })
    const p = r.feedByUrl(old)
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain('GATE-ARGS --checks-only')
  })
})
