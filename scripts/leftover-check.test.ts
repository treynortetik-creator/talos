// scripts/leftover-check.sh in a throwaway repo (a bare origin, a clone that holds a copy of the script): the commits of origin/handoff/*
// that the candidate lacks are listed and the exit is 1; --main answers whether a sha is on origin/main (0 or 1). No network: origin is
// a folder.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? '',
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  ...extra,
})
const git = (cwd: string, args: string[], extra: Record<string, string> = {}) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'talos-leftover-'))
  made.push(dir)
  const origin = join(dir, 'origin.git')
  const clone = join(dir, 'clone')
  const other = join(dir, 'other')
  git(dir, ['init', '-q', '--bare', '-b', 'main', origin])
  git(dir, ['clone', '-q', origin, clone])
  mkdirSync(join(clone, 'scripts'))
  copyFileSync(join(ROOT, 'scripts/leftover-check.sh'), join(clone, 'scripts/leftover-check.sh'))
  writeFileSync(join(clone, 'a.txt'), 'a\n')
  git(clone, ['add', '-A'])
  git(clone, ['commit', '-qm', 'First'])
  git(clone, ['push', '-q', 'origin', 'HEAD:main'])
  git(dir, ['clone', '-q', origin, other])
  const commitOn = (repo: string, branch: string | null, subject: string, date?: string) => {
    if (branch) git(repo, ['checkout', '-q', '-B', branch, 'origin/main'])
    writeFileSync(join(repo, `${subject.replace(/\W/g, '_')}.txt`), 'x\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-qm', subject], date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {})
    return git(repo, ['rev-parse', 'HEAD'])
  }
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [join(clone, 'scripts/leftover-check.sh'), ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: env(extra),
    })
    return { status: r.status, out: r.stdout, err: r.stderr }
  }
  return { dir, origin, clone, other, git, commitOn, run }
}

describe('leftover-check.sh <sha>', () => {
  it('lists a handoff commit whose subject is nowhere in the candidate, and exits 1', () => {
    const s = setup()
    s.commitOn(s.other, 'handoff/pilot', 'Reviewed fix')
    git(s.other, ['push', '-q', 'origin', 'handoff/pilot'])
    git(s.clone, ['fetch', '-q', 'origin'])
    const r = s.run([git(s.clone, ['rev-parse', 'origin/main'])])
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/^pilot \| [0-9a-f]+ Reviewed fix\n$/)
  })
})
