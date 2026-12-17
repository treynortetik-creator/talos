// gate-reads: kit/*
// Issue #1893: kit/VERSION stayed 1.2.2-cli while kit/ changed by thousands of lines, and plugin-release.py never overwrites a sealed
// release, so existing installs kept the old kit. Two things are pinned here: the release check (scripts/kit-version-check.py) that
// stops it coming back, and the upgrade from a release sealed by the old kit to the current one, with the changed files arriving.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { ROOT } from './size-report.ts'

const CHECK = join(ROOT, 'scripts', 'kit-version-check.py')
// the commit that named kit/VERSION 1.2.2-cli (12-13): the kit an install sealed under that version came from here
const SEALED_COMMIT = '4edbe918d'
const made: string[] = []
afterAll(() => {
  for (const d of made) {
    spawnSync('chmod', ['-R', 'u+w', d])
    rmSync(d, { recursive: true, force: true })
  }
})
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'talos-kit-bump-'))
  made.push(d)
  return d
}
// The run's own CI markers stay out too: kit-version-check.py reads CI_RELEASE and GITHUB_ACTIONS as "in CI", so a release
// run's env would turn every 'gate'-mode call below into CI mode (exit 2). Each call sets the mode it tests.
const CI_MARKERS = new Set(['CI', 'CI_RELEASE', 'CI_NIGHTLY', 'GITHUB_ACTIONS'])
const cleanEnv = () => {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith('GIT_') && !k.startsWith('TALOS_') && !CI_MARKERS.has(k)) env[k] = v
  return env
}
const run = (cmd: string, args: string[], cwd: string, extra: Record<string, string> = {}) =>
  spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...cleanEnv(), ...extra } })
const git = (cwd: string, ...args: string[]) => {
  const r = run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], cwd)
  expect(r.status, r.stderr).toBe(0)
  return r.stdout.trim()
}
/** mode 'gate': what a push gate or a hand run sees; 'ci': what ci-local.sh sets for every CI and release run. */
const check = (repo: string, mode: 'gate' | 'ci' = 'gate', args: string[] = []) =>
  run('python3', ['-I', CHECK, '--repo', repo, ...args], repo, mode === 'ci' ? { TALOS_CI_NESTED: '1' } : {})
const edit = (repo: string, rel: string, text: string) => writeFileSync(join(repo, rel), text)
const commit = (repo: string, msg: string) => {
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', msg)
}
const setApp = (repo: string, v: string) => edit(repo, 'package.json', `{"name":"x","version":"${v}"}\n`)

/**
 * A repo holding a copy of today's kit as it was released: "Version 0.1.0" (package.json 0.1.0, kit/VERSION 7.0.0-test), then one
 * ordinary commit on top, so the release is a commit before HEAD.
 */
function releasedRepo(): string {
  const repo = temp()
  git(repo, 'init', '-q')
  cpSync(join(ROOT, 'kit'), join(repo, 'kit'), { recursive: true, filter: (s) => !s.includes('__pycache__') })
  edit(repo, 'kit/VERSION', '7.0.0-test\n')
  setApp(repo, '0.1.0')
  commit(repo, 'Version 0.1.0')
  edit(repo, 'notes.txt', 'later work\n')
  commit(repo, 'later work')
  return repo
}
const guard = 'kit/hooks/compaction-guard.py'
const touch = (repo: string, rel = guard) => edit(repo, rel, `${readFileSync(join(repo, rel), 'utf8')}\n# changed\n`)

describe('kit-version-check: the first kit change after a release needs a new kit/VERSION', () => {
  it(
    'a kit change on the same VERSION after the release is red and names the file',
    () => {
      const repo = releasedRepo()
      expect(check(repo).status, check(repo).stderr).toBe(0)
      touch(repo)
      const bad = check(repo)
      expect(bad.status).toBe(1)
      expect(bad.stderr).toContain('kit/VERSION is still 7.0.0-test')
      expect(bad.stderr).toContain('hooks/compaction-guard.py')
      expect(bad.stderr).toContain('Version 0.1.0 commit')
    },
    scaled(60_000),
  )

  it(
    'after the bump a later kit change with no further bump is green (it rides along until the next release)',
    () => {
      const repo = releasedRepo()
      touch(repo)
      edit(repo, 'kit/VERSION', '7.0.1-test\n')
      const good = check(repo)
      expect(good.status, good.stderr).toBe(0)
      expect(good.stdout).toContain('7.0.1-test now')
      commit(repo, 'kit change and bump')
      edit(repo, 'kit/scripts/brand-new.py', 'print(2)\n')
      const later = check(repo)
      expect(later.status, later.stderr).toBe(0)
    },
    scaled(60_000),
  )

  it(
    'a file no release carries (docs/) does not ask for a bump; a new file does',
    () => {
      const repo = releasedRepo()
      mkdirSync(join(repo, 'kit', 'docs'), { recursive: true })
      edit(repo, 'kit/docs/note.md', 'not shipped\n')
      expect(check(repo).status).toBe(0)
      edit(repo, 'kit/scripts/brand-new.py', 'print(1)\n')
      const r = check(repo)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('scripts/brand-new.py')
    },
    scaled(60_000),
  )

  it(
    'a release is a commit BEFORE HEAD: on the release commit itself the base is the release before it',
    () => {
      const repo = releasedRepo()
      touch(repo)
      setApp(repo, '0.2.0')
      commit(repo, 'Version 0.2.0') // HEAD is a release commit whose kit changed under the same VERSION: the 0.1.0 release is the base
      const r = check(repo, 'ci')
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('Version 0.1.0 commit')
    },
    scaled(60_000),
  )

  it(
    'a mac-v<X.Y.Z> tag reachable from HEAD is the base when there is one, ahead of a package.json version commit',
    () => {
      const repo = releasedRepo()
      git(repo, 'tag', 'mac-v0.1.0', 'HEAD~1')
      touch(repo)
      setApp(repo, '0.2.0')
      commit(repo, 'Version 0.2.0')
      edit(repo, 'notes.txt', 'more\n')
      commit(repo, 'more')
      // against the 0.2.0 version commit the kit is unchanged; against the tag it changed under the same VERSION
      const r = check(repo)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('tag mac-v0.1.0')
      git(repo, 'tag', '-d', 'mac-v0.1.0')
      expect(check(repo).status).toBe(0)
    },
    scaled(60_000),
  )

  it('no release to compare with: the gate warns and passes, CI and a release run fail with exit 2', () => {
    const repo = temp()
    git(repo, 'init', '-q')
    cpSync(join(ROOT, 'kit'), join(repo, 'kit'), { recursive: true, filter: (s) => !s.includes('__pycache__') })
    edit(repo, 'unrelated.txt', 'x\n')
    commit(repo, 'no release yet')
    const gate = check(repo, 'gate')
    expect(gate.status).toBe(0)
    expect(gate.stderr).toContain('warning: not checked')
    expect(gate.stderr).toContain('no release to compare with')
    const ci = check(repo, 'ci')
    expect(ci.status).toBe(2)
    expect(ci.stderr).toContain('CI and release runs fail on this')
    const rel = run('python3', ['-I', CHECK, '--repo', repo], repo, { CI_RELEASE: '1' })
    expect(rel.status).toBe(2)
  })

  it('a failing git, or a base that does not exist, is exit 2 in CI (never 1, which would read as a verdict on the kit) and a warning in the gate', () => {
    const notRepo = temp()
    expect(check(notRepo, 'ci').status).toBe(2)
    expect(check(notRepo, 'gate').status).toBe(0)
    const repo = releasedRepo()
    const r = check(repo, 'ci', ['--base', 'no-such-ref'])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('no-such-ref')
  })

  // The release path and CI run this: the tree under test must name a new version whenever its kit differs from the last release.
  it(
    'this checkout: kit/ matches the last release, or kit/VERSION has moved',
    () => {
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('GIT_')) env[k] = v
      const r = spawnSync('python3', ['-I', CHECK, '--repo', ROOT], { cwd: ROOT, encoding: 'utf8', env }) // CI mode when CI runs it
      expect(r.status, r.stderr).toBe(0)
    },
    scaled(60_000),
  )
})

describe('upgrade from a release sealed at 1.2.2-cli', () => {
  it(
    'the old kit seals 1.2.2-cli; the current kit (ensure --activate, as the updater runs it) builds the new release, moves current, and the changed files arrive',
    () => {
      const work = temp()
      const oldSrc = join(work, 'old')
      mkdirSync(oldSrc)
      const tar = spawnSync('git', ['-C', ROOT, 'archive', SEALED_COMMIT, 'kit'], { maxBuffer: 256 * 1024 * 1024 })
      expect(tar.status, String(tar.stderr)).toBe(0)
      expect(spawnSync('tar', ['-x', '-C', oldSrc], { input: tar.stdout }).status).toBe(0)
      const oldKit = join(oldSrc, 'kit')
      expect(readFileSync(join(oldKit, 'VERSION'), 'utf8').trim()).toBe('1.2.2-cli')
      const vendor = join(work, 'vendor')
      const env = { TALOS_KIT_HOME: vendor, HOME: work }
      const sealed = run(
        'python3',
        ['-I', join(oldKit, 'scripts', 'plugin-release.py'), 'ensure', '--source', oldKit, '--activate'],
        work,
        env,
      )
      expect(sealed.status, sealed.stderr).toBe(0)
      expect(sealed.stdout.trim()).toBe('kit release 1.2.2-cli built and activated')
      const oldFile = join(vendor, 'releases', '1.2.2-cli', 'talos-kit', 'hooks', 'compaction-guard.py')
      const oldBytes = readFileSync(oldFile, 'utf8')

      const newKit = join(ROOT, 'kit')
      const newVersion = readFileSync(join(newKit, 'VERSION'), 'utf8').trim()
      expect(newVersion).not.toBe('1.2.2-cli')
      const up = run(
        'python3',
        ['-I', join(newKit, 'scripts', 'plugin-release.py'), 'ensure', '--source', newKit, '--activate'],
        work,
        env,
      )
      expect(up.status, up.stderr).toBe(0)
      expect(up.stdout.trim()).toBe(`kit release ${newVersion} built and activated`)
      expect(up.stderr).not.toContain('sealed with other content')
      expect(readlinkSync(join(vendor, 'current'))).toContain(newVersion)
      // a file the kit changed since the seal now has today's bytes, and the old release is untouched
      const arrived = readFileSync(join(vendor, 'current', 'talos-kit', 'hooks', 'compaction-guard.py'), 'utf8')
      expect(arrived).toBe(readFileSync(join(newKit, 'hooks', 'compaction-guard.py'), 'utf8'))
      expect(arrived).not.toBe(oldBytes)
      expect(readFileSync(oldFile, 'utf8')).toBe(oldBytes)
      // a file that did not exist in the sealed kit arrives too
      expect(existsSync(join(vendor, 'current', 'talos-kit', 'scripts', 'wiki-index.py'))).toBe(true)
      expect(existsSync(join(vendor, 'releases', '1.2.2-cli', 'talos-kit', 'scripts', 'wiki-index.py'))).toBe(false)
    },
    scaled(120_000),
  )
})
