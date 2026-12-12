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
  /** the hook alone for a new branch `feat` at HEAD, told that the push goes to `url` (as git passes the push url) */
  const feedTo = (url: string) =>
    spawnSync('bash', ['scripts/pre-push.sh', 'origin', url], {
      cwd: other,
      env: hook,
      encoding: 'utf8',
      input: `refs/heads/feat ${ok(other, 'rev-parse', 'HEAD')} refs/heads/feat ${'0'.repeat(40)}\n`,
    })
  return { T, other, ok, commit, push, feed, feedTo, feedByUrl, ranHeavyLock: () => existsSync(mark) }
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

// A plain branch cut from burn: burn holds history main lacks, so the change is measured from burn's merge-base while that base is
// not on main (as for sdk). The stand-in gate.sh writes down --base, which is the proof of where the range starts.
describe('a plain branch built on burn', () => {
  const baseOf = (stderr: string) => /GATE-ARGS --base (\S+)/.exec(stderr)?.[1]
  /** burn gets a Swift-only commit that main lacks, pushed past the hook; returns burn's tip */
  const burnWithSwift = (r: ReturnType<typeof setup>) => {
    r.commit(r.other, { 'apps/desktop/Sources/A.swift': 'let a = 1\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'burn')
    return r.ok(r.other, 'rev-parse', 'HEAD')
  }

  it('is measured from burn: the one TS change, with no burn-only Swift in the range', () => {
    const r = setup()
    const burnTip = burnWithSwift(r)
    r.ok(r.other, 'checkout', '-q', '-b', 'feat')
    r.commit(r.other, { 'apps/web/src/t.ts': 't\n' })
    const p = r.push('feat')
    expect(p.status, p.stderr).toBe(0)
    expect(baseOf(p.stderr)).toBe(burnTip)
    expect(p.stderr).toContain('--fast')
    const names = r.ok(r.other, 'diff', '--name-only', burnTip, 'HEAD')
    expect(names).toBe('apps/web/src/t.ts')
  })

  it('a branch cut from main is measured from main, as before', () => {
    const r = setup()
    burnWithSwift(r)
    const mainTip = r.ok(r.other, 'rev-parse', 'origin/main')
    r.ok(r.other, 'checkout', '-q', '-b', 'feat', 'origin/main')
    // main's copy of gate.sh is the real one: put the stand-in back (it is not a gate input of the push under test)
    r.commit(r.other, { 'apps/web/src/t.ts': 't\n', 'scripts/gate.sh': '#!/bin/sh\necho "GATE-ARGS $*" >&2\nexit 0\n' })
    const p = r.push('feat')
    expect(p.status, p.stderr).toBe(0)
    expect(baseOf(p.stderr)).toBe(mainTip)
  })

  it('a burn base that main already has is measured from main', () => {
    const r = setup()
    const burnTip = burnWithSwift(r)
    r.ok(r.other, 'checkout', '-q', '-b', 'feat')
    r.commit(r.other, { 'apps/web/src/t.ts': 't\n' })
    // burn lands on main, and main moves on; the branch then takes main in
    r.ok(r.other, 'checkout', '-q', '-b', 'm', burnTip)
    r.commit(r.other, { 'apps/web/src/m2.ts': 'm\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'm:refs/heads/main')
    const mainTip = r.ok(r.other, 'rev-parse', 'HEAD')
    r.ok(r.other, 'checkout', '-q', 'feat')
    r.ok(r.other, 'merge', '-q', '--no-ff', '-m', 'take main', 'origin/main')
    const p = r.push('feat')
    expect(p.status, p.stderr).toBe(0)
    expect(baseOf(p.stderr)).toBe(mainTip)
  })

  it('is measured from main when the local burn is not the remote burn', () => {
    const r = setup()
    burnWithSwift(r)
    r.ok(r.other, 'checkout', '-q', '-b', 'feat')
    r.commit(r.other, { 'apps/web/src/t.ts': 't\n' })
    // the remote's burn moves on (a second clone's push is faked by a direct update of the bare repo through a throwaway branch)
    r.ok(r.other, 'checkout', '-q', '-b', 'later', 'origin/burn')
    r.commit(r.other, { 'apps/web/src/later.ts': 'l\n' })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'later:refs/heads/burn')
    r.ok(r.other, 'update-ref', 'refs/remotes/origin/burn', 'origin/burn~1')
    r.ok(r.other, 'checkout', '-q', 'feat')
    const mainTip = r.ok(r.other, 'rev-parse', 'origin/main')
    const p = r.push('feat')
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain("is not the remote's burn")
    expect(baseOf(p.stderr)).toBe(mainTip)
  })

  // fail closed: when burn cannot be confirmed on the remote the push reaches, the range is main's (the wider one)
  const unconfirmed: [string, (r: ReturnType<typeof setup>) => string][] = [
    ['the remote cannot be reached', (r) => join(r.T, 'no-such-remote.git')],
    [
      'the remote has no burn',
      (r) => {
        const bare = join(r.T, 'no-burn.git')
        r.ok(r.T, 'init', '-q', '--bare', bare)
        r.ok(r.other, 'push', '-q', '--no-verify', bare, 'origin/main:refs/heads/main')
        return bare
      },
    ],
  ]
  for (const [name, url] of unconfirmed) {
    it(`is measured from main when ${name}`, () => {
      const r = setup()
      burnWithSwift(r)
      r.ok(r.other, 'checkout', '-q', '-b', 'feat')
      r.commit(r.other, { 'apps/web/src/t.ts': 't\n' })
      const p = r.feedTo(url(r))
      expect(p.status, p.stderr).toBe(0)
      expect(p.stderr).toContain("is not the remote's burn")
      expect(baseOf(p.stderr)).toBe(r.ok(r.other, 'rev-parse', 'origin/main'))
    })
  }

  it('checks burn on the push url: burn-only personal data is not skipped when the push url holds no burn', () => {
    const r = setup()
    r.commit(r.other, { 'docs/n.md': mail })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'burn') // the fetch url holds this burn
    const pushTarget = join(r.T, 'push-target.git')
    r.ok(r.T, 'init', '-q', '--bare', pushTarget)
    r.ok(r.other, 'push', '-q', '--no-verify', pushTarget, 'origin/main:refs/heads/main')
    r.ok(r.other, 'config', 'remote.origin.pushurl', pushTarget)
    r.ok(r.other, 'checkout', '-q', '-b', 'feat')
    r.commit(r.other, { 'apps/web/src/t.ts': 't\n' })
    const p = r.push('feat')
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('the personal-data check failed')
    expect(p.stderr).not.toContain('GATE-ARGS')
  })

  it('does not read burn through an insteadOf that sends the push url to another repo', () => {
    const r = setup()
    r.commit(r.other, { 'docs/n.md': mail })
    r.ok(r.other, 'push', '-q', '--no-verify', 'origin', 'burn') // the real origin holds this burn
    const pushDir = join(r.T, 'p')
    const pushRepo = join(pushDir, 'origin.git')
    mkdirSync(pushDir)
    r.ok(r.T, 'init', '-q', '--bare', pushRepo)
    r.ok(r.other, 'push', '-q', '--no-verify', pushRepo, 'origin/main:refs/heads/main') // main only, no burn
    const base = `${r.T}/`
    r.ok(r.other, 'config', 'remote.origin.url', 'alias:origin.git')
    r.ok(r.other, 'config', `url.${pushDir}/.pushInsteadOf`, 'alias:') // the push goes to p/origin.git
    r.ok(r.other, 'config', '--add', `url.${base}.insteadOf`, 'alias:') // a read of the alias is the real origin
    r.ok(r.other, 'config', '--add', `url.${base}.insteadOf`, `${pushDir}/`) // and a read of p/ is the real origin too
    r.ok(r.other, 'checkout', '-q', '-b', 'feat')
    r.commit(r.other, { 'apps/web/src/t.ts': 't\n' })
    const p = r.push('feat')
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('the personal-data check failed')
    expect(p.stderr).not.toContain('GATE-ARGS')
  })
})
