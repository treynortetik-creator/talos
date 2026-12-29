// gate-reads: kit/*
// A Mac keeps the first release sealed under a version. A changed kit must get a new one.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { ROOT } from './size-report.ts'

const CHECK = join(ROOT, 'scripts', 'kit-version-check.py')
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
const check = (repo: string) => run('python3', ['-I', CHECK, '--repo', repo], repo, { CI_RELEASE: '1' })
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

it(
  'a changed kit cannot reuse the version a Mac has already sealed',
  () => {
    const repo = releasedRepo()
    const before = check(repo)
    expect(before.status, before.stderr).toBe(0)
    touch(repo)
    expect(check(repo).status).toBe(1)
  },
  scaled(60_000),
)

it('a release fails closed without a base to compare', () => {
  const repo = temp()
  git(repo, 'init', '-q')
  edit(repo, 'unrelated.txt', 'x\n')
  commit(repo, 'no release yet')
  expect(run('python3', ['-I', CHECK, '--repo', repo], repo, { CI_RELEASE: '1' }).status).toBe(2)
})
