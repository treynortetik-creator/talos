// weekly-snapshot.sh makes its one commit even where git has no identity (a fresh Linux user, the PC's distro user): it gives the
// commit Talos's neutral identity, and only when the repository has no identity of its own. Temp folders only, no global git config.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const SCRIPT = join(ROOT, 'kit', 'scripts', 'weekly-snapshot.sh')
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function agent(identity?: { name: string; email: string }) {
  const t = mkdtempSync(join(tmpdir(), 'snapshot-id-'))
  made.push(t)
  const home = join(t, 'home')
  const dir = join(t, 'agent')
  mkdirSync(home)
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'memory'))
  writeFileSync(join(dir, 'memory', 'note.md'), 'a note\n')
  spawnSync('cp', [SCRIPT, join(dir, 'scripts', 'weekly-snapshot.sh')])
  // no git config of any kind: no global file, no system file, no identity in the environment
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...a: string[]) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env })
  expect(git('init', '-q').status).toBe(0)
  if (identity) {
    git('config', 'user.name', identity.name)
    git('config', 'user.email', identity.email)
  }
  const snapshot = () =>
    spawnSync('bash', [join(dir, 'scripts', 'weekly-snapshot.sh')], { encoding: 'utf8', cwd: dir, env })
  return { git, snapshot }
}

describe('weekly-snapshot.sh: its commit works with no git identity', () => {
  it('a home with no git config commits, as Talos', () => {
    const a = agent()
    const r = a.snapshot()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain('snapshot: committed 1 file(s)')
    expect(a.git('log', '-1', '--format=%an <%ae>').stdout.trim()).toBe('Talos <talos@example.com>')
  })

  it("a repository that has its own identity keeps it: the owner's name is never replaced", () => {
    const a = agent({ name: 'Alex Owner', email: 'alex@example.org' })
    const r = a.snapshot()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(a.git('log', '-1', '--format=%an <%ae>').stdout.trim()).toBe('Alex Owner <alex@example.org>')
  })
})

describe('weekly-snapshot.sh: a deleted snapshot folder', () => {
  it('commits the deletion of a tracked wiki folder that is gone from disk', () => {
    const a = agent({ name: 'Alex Owner', email: 'alex@example.org' })
    const dir = a.git('rev-parse', '--show-toplevel').stdout.trim()
    mkdirSync(join(dir, 'wiki'))
    writeFileSync(join(dir, 'wiki', 'topic.md'), 'A topic\n')
    a.git('add', 'wiki', 'memory')
    a.git('commit', '-qm', 'initial wiki')
    rmSync(join(dir, 'wiki'), { recursive: true })
    const r = a.snapshot()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(a.git('ls-tree', '-r', '--name-only', 'HEAD', 'wiki').stdout.trim(), r.stdout).toBe('')
  })
})
