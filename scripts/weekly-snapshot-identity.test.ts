import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const SCRIPT = join(ROOT, 'kit', 'scripts', 'weekly-snapshot.sh')
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})

function agent() {
  const t = mkdtempSync(join(tmpdir(), 'snapshot-id-'))
  made.push(t)
  const home = join(t, 'home')
  const dir = join(t, 'agent')
  mkdirSync(home)
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'memory'))
  writeFileSync(join(dir, 'memory', 'note.md'), 'a note\n')

  copyFileSync(SCRIPT, join(dir, 'scripts', 'weekly-snapshot.sh'))
  // no git config of any kind: no global file, no system file, no identity in the environment
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...a: string[]) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env })
  expect(git('init', '-q').status).toBe(0)
  const snapshot = () =>
    spawnSync('bash', [join(dir, 'scripts', 'weekly-snapshot.sh')], { encoding: 'utf8', cwd: dir, env })
  return { git, snapshot, dir }
}

it('backs up notes and records a deleted wiki even without a Git identity', () => {
  const { dir, git, snapshot } = agent()
  mkdirSync(join(dir, 'wiki'))
  writeFileSync(join(dir, 'wiki', 'topic.md'), 'A topic\n')

  expect(snapshot().status).toBe(0)
  expect(git('show', 'HEAD:memory/note.md').stdout).toBe('a note\n')
  expect(git('show', 'HEAD:wiki/topic.md').stdout).toBe('A topic\n')
  rmSync(join(dir, 'wiki'), { recursive: true })
  expect(snapshot().status).toBe(0)
  expect(git('ls-tree', '--name-only', 'HEAD', 'wiki').stdout).toBe('')
})
