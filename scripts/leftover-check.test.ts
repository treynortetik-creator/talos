// scripts/leftover-check.sh in a throwaway repo (a bare origin, a clone that holds a copy of the script): the commits of origin/handoff/*
// that the candidate lacks are listed and the exit is 1; --main answers whether a sha is on origin/main (0 or 1). No network: origin is
// a folder.
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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
  it('says nothing and exits 0 when the same subject landed (a squash or a cherry-pick counts)', () => {
    const s = setup()
    s.commitOn(s.other, 'handoff/pilot', 'Reviewed fix')
    git(s.other, ['push', '-q', 'origin', 'handoff/pilot'])
    s.commitOn(s.clone, null, 'Reviewed fix')
    git(s.clone, ['fetch', '-q', 'origin'])
    const r = s.run([git(s.clone, ['rev-parse', 'HEAD'])])
    expect(r).toMatchObject({ status: 0, out: '' })
  })
  it('leaves out branches older than the date, and lists them when the date is moved back', () => {
    const s = setup()
    s.commitOn(s.other, 'handoff/old', 'Ancient fix', '2020-01-02T00:00:00Z')
    git(s.other, ['push', '-q', 'origin', 'handoff/old'])
    git(s.clone, ['fetch', '-q', 'origin'])
    const head = git(s.clone, ['rev-parse', 'HEAD'])
    expect(s.run([head]).status).toBe(0)
    const r = s.run([head, '2019-01-01'])
    expect(r.status).toBe(1)
    expect(r.out).toContain('old | ')
  })
  it('uses the repo it runs in and a private temp folder that is removed (no /tmp file, no fixed home path)', () => {
    const text = readFileSync(join(ROOT, 'scripts/leftover-check.sh'), 'utf8')
    expect(text).not.toMatch(/Documents\/talos-app|\/tmp\/all/)
    const s = setup()
    const tmp = join(s.dir, 'tmp')
    mkdirSync(tmp)
    s.run([git(s.clone, ['rev-parse', 'HEAD'])], { TMPDIR: tmp })
    expect(readdirSync(tmp)).toEqual([])
    // run from another folder: it still reads its own checkout
    expect(s.run([git(s.clone, ['rev-parse', 'HEAD'])]).status).toBe(0)
  })
  it('a bad sha or date is exit 2, never 0', () => {
    const s = setup()
    expect(s.run(['nothex!']).status).toBe(2)
    expect(s.run(['0'.repeat(40)]).status).toBe(2)
    expect(s.run([git(s.clone, ['rev-parse', 'HEAD']), 'yesterday']).status).toBe(2)
  })
})

describe('leftover-check.sh --main <sha>', () => {
  it('is 0 for a sha on origin/main and 1 for one that is not', () => {
    const s = setup()
    const onMain = git(s.clone, ['rev-parse', 'HEAD'])
    const local = s.commitOn(s.clone, null, 'Local only')
    expect(s.run(['--main', onMain])).toMatchObject({ status: 0 })
    const r = s.run(['--main', local])
    expect(r.status).toBe(1)
    expect(r.out).toContain('is not on origin/main')
  })
  it('fetches first: a sha that only origin has since the last fetch is on main', () => {
    const s = setup()
    const fresh = s.commitOn(s.other, null, 'Landed after the last fetch')
    git(s.other, ['push', '-q', 'origin', 'HEAD:main'])
    expect(existsSync(join(s.clone, '.git'))).toBe(true)
    expect(s.run(['--main', fresh]).status).toBe(0)
  })
  it('a local branch called origin/main never stands in for the fetched one', () => {
    const s = setup()
    const local = s.commitOn(s.clone, null, 'Local only')
    git(s.clone, ['branch', 'origin/main', local])
    expect(s.run(['--main', local]).status).toBe(1)
  })
  it('an unreachable origin is exit 2, not "yes"', () => {
    const s = setup()
    git(s.clone, ['remote', 'set-url', 'origin', join(s.dir, 'gone.git')])
    expect(s.run(['--main', git(s.clone, ['rev-parse', 'HEAD'])]).status).toBe(2)
  })
})
