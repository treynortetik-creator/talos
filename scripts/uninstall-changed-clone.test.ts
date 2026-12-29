// kit/uninstall.sh deletes the Chronos clone an older kit made (~/.local/share/talos/chronos) only when apps/chronos/old-clone.sh says it is
// as Talos installed it. One the owner changed, or one that could not be checked, stays, and the owner is told where it is and why.
// Everything runs in a pretend HOME, with a launchctl that refuses first on PATH (root-install-harness.ts).
// gate-reads: kit/* apps/chronos/*
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { cachedSandbox, REPO, refusingPath, type Sandbox } from './root-install-harness.ts'

const KIT = join(REPO, 'kit')
const ORIGIN = 'https://github.com/treynortetik-creator/chronos'
type Machine = { sb: Sandbox; clone: string; up: string; pin: string; path: string }

function gitIn(cwd: string, path: string, home: string, ...args: string[]) {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: path, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null' },
  })
  expect(r.status, `git ${args.join(' ')}\n${r.stdout}${r.stderr}`).toBe(0)
  return r.stdout.trim()
}
const git = (m: Machine, ...args: string[]) => gitIn(m.clone, m.path, m.sb.home, ...args)
const upstream = (m: Machine, ...args: string[]) => gitIn(m.up, m.path, m.sb.home, ...args)

/** A home that still has the clone an older kit made, at a commit that counts as pinned. */
const machine = (): Machine => {
  const { sb, value } = cachedSandbox('machine', makeMachine)
  return { ...value, sb }
}
function makeMachine(sb: Sandbox): Machine {
  const clone = join(sb.home, '.local', 'share', 'talos', 'chronos')
  const up = join(sb.root, 'upstream')
  const m = { sb, clone, up, pin: '', path: refusingPath() }
  mkdirSync(join(up, 'bin'), { recursive: true })
  writeFileSync(join(up, 'README.md'), 'the scheduler\n')
  writeFileSync(join(up, 'bin', 'chronos'), 'x = 1\n')
  writeFileSync(join(up, 'uninstall.sh'), '#!/bin/sh\necho "chronos uninstalled"\n', { mode: 0o755 })
  upstream(m, 'init', '-q', '-b', 'main')
  upstream(m, 'add', '-A')
  upstream(m, 'commit', '-q', '-m', 'pinned')
  m.pin = upstream(m, 'rev-parse', 'HEAD')
  mkdirSync(dirname(clone), { recursive: true })
  upstream(m, 'clone', '-q', '--no-hardlinks', up, clone)
  git(m, 'remote', 'set-url', 'origin', ORIGIN)
  git(m, 'checkout', '-q', '--detach', m.pin) // as the old kits left it
  return m
}

function uninstall(m: Machine, args: string[] = []) {
  const r = spawnSync('bash', [join(KIT, 'uninstall.sh'), '--agent-dir', m.sb.agent, ...args], {
    encoding: 'utf8',
    env: {
      PATH: m.path,
      HOME: m.sb.home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      PYTHONDONTWRITEBYTECODE: '1',
      CHRONOS_TEST_MODE: '1',
      TALOS_OLD_CLONE_PINS: m.pin,
    },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
const mine = (m: Machine) => writeFileSync(join(m.clone, 'README.md'), 'mine\n')

it('purging the scheduler keeps local edits', () => {
  const m = machine()
  const config = join(m.sb.home, '.config', 'chronos')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'config.json'), '{}\n')
  writeFileSync(join(config, 'jobs.json'), '[]\n')
  mine(m)
  const r = uninstall(m, ['--purge-chronos', '--yes'])
  expect(r.code, r.out).toBe(0)
  expect(readFileSync(join(m.clone, 'README.md'), 'utf8')).toBe('mine\n')
})

it('keeps a local commit even if only its reflog still references it', () => {
  const m = machine()
  mine(m)
  git(m, 'commit', '-qam', 'mine')
  const saved = git(m, 'rev-parse', 'HEAD')
  git(m, 'checkout', '-q', '--detach', m.pin)
  const r = uninstall(m)
  expect(r.code, r.out).toBe(0)
  expect(git(m, 'show', `${saved}:README.md`)).toBe('mine')
})

it('keeps a linked worktree usable', () => {
  const m = machine()
  const wt = join(m.sb.root, 'wt')
  git(m, 'worktree', 'add', '-q', '--detach', wt)
  const r = uninstall(m)
  expect(r.code, r.out).toBe(0)
  expect(gitIn(wt, m.path, m.sb.home, 'rev-parse', 'HEAD')).toBe(m.pin)
})

it('removes an untouched clone', () => {
  const m = machine()
  const r = uninstall(m)
  expect(existsSync(m.clone)).toBe(false)
  expect(r.code, r.out).toBe(0)
})

it('keeps a clone with an unreadable branch', () => {
  const m = machine()
  writeFileSync(join(m.clone, '.git', 'refs', 'heads', 'mine'), `${'1234567890'.repeat(4)}\n`)
  const r = uninstall(m)
  expect(existsSync(join(m.clone, 'README.md')), r.out).toBe(true)
  expect(r.code, r.out).toBe(0)
})
