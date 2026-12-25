// kit/uninstall.sh deletes the Chronos clone an older kit made (~/.local/share/talos/chronos) only when apps/chronos/old-clone.sh says it is
// as Talos installed it. One the owner changed, or one that could not be checked, stays, and the owner is told where it is and why.
// Everything runs in a pretend HOME, with a launchctl that refuses first on PATH (root-install-harness.ts).
// gate-reads: kit/* apps/chronos/*
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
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
/** what `git fetch` did while the clone's origin was still reachable: the test's upstream is a folder, the recorded origin the real address */
const fetch = (m: Machine) => git(m, '-c', `url.${m.up}.insteadOf=${ORIGIN}`, 'fetch', '-q', '--tags', 'origin')

/** A home that still has the clone an older kit made (a real `git clone`, with upstream's tag and side branch), at a commit that counts as pinned. */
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
  upstream(m, 'checkout', '-q', '-b', 'side')
  upstream(m, 'commit', '-q', '--allow-empty', '-m', 'side')
  upstream(m, 'checkout', '-q', 'main')
  upstream(m, 'commit', '-q', '--allow-empty', '-m', 'a later release')
  upstream(m, 'tag', 'v0.0.1')
  mkdirSync(dirname(clone), { recursive: true })
  upstream(m, 'clone', '-q', '--no-hardlinks', up, clone)
  git(m, 'remote', 'set-url', 'origin', ORIGIN)
  git(m, 'checkout', '-q', '--detach', m.pin) // as the old kits left it
  return m
}

function uninstall(m: Machine, args: string[] = [], kit = KIT) {
  const r = spawnSync('bash', [join(kit, 'uninstall.sh'), '--agent-dir', m.sb.agent, ...args], {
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
const config = (m: Machine, sub: string, name: string, text: string) => {
  mkdirSync(join(m.sb.home, '.config', sub), { recursive: true })
  writeFileSync(join(m.sb.home, '.config', sub, name), text)
}

const mine = (m: Machine) => writeFileSync(join(m.clone, 'README.md'), 'mine\n')
const ELSEWHERE = 'commits of your own that are not checked out'
/** a commit on the detached HEAD the old kit left, then back to the pinned one: only a reflog (and what `hold` adds) still names it */
const commitAndLeave = (m: Machine, hold: string[] = []) => {
  mine(m)
  git(m, 'commit', '-qam', 'mine')
  if (hold.length) git(m, ...hold)
  git(m, 'checkout', '-q', '--detach', m.pin)
}
/** what git does to an entry older than gc.reflogExpire */
const expireReflogs = (m: Machine) => git(m, 'reflog', 'expire', '--expire=all', '--all')
const CHANGES: [string, (m: Machine) => void, string][] = [
  ['an edited file', mine, '1 file edited'],
  ['a new file', (m) => writeFileSync(join(m.clone, 'my-notes.txt'), 'x\n'), '1 new file'],
  [
    'a new file git ignores',
    (m) => {
      appendFileSync(join(m.clone, '.git', 'info', 'exclude'), 'secret.txt\n')
      writeFileSync(join(m.clone, 'secret.txt'), 'x\n')
    },
    '1 new file',
  ],
  [
    'a commit',
    (m) => {
      mine(m)
      git(m, 'commit', '-qam', 'mine')
    },
    '1 commit of your own',
  ],
  [
    'a commit on another branch',
    (m) => {
      git(m, 'checkout', '-q', '-b', 'mine')
      mine(m)
      git(m, 'commit', '-qam', 'mine')
      git(m, 'checkout', '-q', '--detach', m.pin)
    },
    ELSEWHERE,
  ],
  [
    'a stash',
    (m) => {
      mine(m)
      git(m, 'stash', '-q')
    },
    ELSEWHERE,
  ],
  ['a commit left on a detached HEAD', (m) => commitAndLeave(m), ELSEWHERE],
  ['a commit held by a tag', (m) => commitAndLeave(m, ['tag', 'my-fix']), ELSEWHERE],
  ['a commit held by an annotated tag', (m) => commitAndLeave(m, ['tag', '-a', '-m', 'x', 'my-fix']), ELSEWHERE],
  [
    'a commit held only by a tag, its reflog expired',
    (m) => {
      commitAndLeave(m, ['tag', 'my-fix'])
      expireReflogs(m)
    },
    ELSEWHERE,
  ],
  [
    'a commit on a branch, its reflog expired',
    (m) => {
      commitAndLeave(m, ['branch', 'mine'])
      expireReflogs(m)
    },
    ELSEWHERE,
  ],
  [
    'a commit on a branch that was deleted',
    (m) => {
      commitAndLeave(m, ['branch', 'mine'])
      git(m, 'branch', '-q', '-D', 'mine')
    },
    ELSEWHERE,
  ],
  [
    'a commit made in a linked worktree',
    (m) => {
      const wt = join(m.sb.root, 'wt')
      git(m, 'worktree', 'add', '-q', '--detach', wt)
      gitIn(wt, m.path, m.sb.home, 'commit', '-q', '--allow-empty', '-m', 'mine')
    },
    ELSEWHERE,
  ],
  [
    'a linked worktree',
    (m) => git(m, 'worktree', 'add', '-q', '--detach', join(m.sb.root, 'wt')),
    'a git worktree of yours is linked to it',
  ],
  [
    'no git data',
    (m) => rmSync(join(m.clone, '.git'), { recursive: true, force: true }),
    'it is not a git copy of the scheduler',
  ],
]

describe('kit/uninstall.sh and the Chronos clone an older kit made', () => {
  it.each(CHANGES)('keeps a clone with %s, says where it is and what changed', (_name, change, what) => {
    const m = machine()
    change(m)
    const before = readFileSync(join(m.clone, 'README.md'), 'utf8')
    const r = uninstall(m)
    expect(existsSync(join(m.clone, 'README.md')), r.out).toBe(true)
    expect(readFileSync(join(m.clone, 'README.md'), 'utf8')).toBe(before)
    expect(r.out).toContain(`kept the Chronos clone at ${m.clone}: it is not as Talos installed it (${what}).`)
    expect(r.out).not.toContain('removed the pinned Chronos clone')
    expect(r.code, r.out).toBe(0)
  })

  it.each(['--remove-chronos', '--purge-chronos'])('%s removes the scheduler and keeps a changed clone', (flag) => {
    const m = machine()
    config(m, 'chronos', 'config.json', '{}\n')
    config(m, 'chronos', 'jobs.json', '[]\n')
    mine(m)
    const r = uninstall(m, [flag, '--yes'])
    expect(r.out).toContain('chronos uninstalled')
    expect(existsSync(join(m.clone, 'README.md')), r.out).toBe(true)
    expect(r.out).toContain('(1 file edited)')
    expect(r.code, r.out).toBe(0)
  })

  const UNCHANGED: [string, (m: Machine) => void][] = [
    ['as the old kit left it', () => {}],
    [
      'with only Python cache files added',
      (m) => {
        mkdirSync(join(m.clone, 'bin', '__pycache__'), { recursive: true })
        writeFileSync(join(m.clone, 'bin', '__pycache__', 'a.cpython-312.pyc'), 'x')
      },
    ],
    [
      'fetched again after upstream rewrote a branch',
      (m) => {
        upstream(m, 'checkout', '-q', 'side')
        upstream(m, 'commit', '-q', '--amend', '--allow-empty', '-m', 'side, rewritten')
        fetch(m)
        expect(git(m, 'reflog', 'show', 'origin/side')).toContain('forced-update')
      },
    ],
    [
      'moved through other upstream commits',
      (m) => {
        git(m, 'checkout', '-q', 'v0.0.1')
        git(m, 'checkout', '-q', '--detach', m.pin)
      },
    ],
    ['with its reflogs gone', (m) => rmSync(join(m.clone, '.git', 'logs'), { recursive: true, force: true })],
  ]
  it.each(UNCHANGED)('still removes a clone nobody changed, %s', (_name, change) => {
    const m = machine()
    change(m)
    const r = uninstall(m)
    expect(r.out).toContain(`removed the pinned Chronos clone at ${m.clone}`)
    expect(existsSync(m.clone)).toBe(false)
    expect(r.code, r.out).toBe(0)
  })

  it('keeps a clone with a branch git cannot read, and says it could not be checked', () => {
    const m = machine()
    writeFileSync(join(m.clone, '.git', 'refs', 'heads', 'mine'), `${'1234567890'.repeat(4)}\n`)
    const r = uninstall(m)
    expect(existsSync(join(m.clone, 'README.md')), r.out).toBe(true)
    expect(r.out).toContain('could not check it for changes of yours (its git history could not be read)')
    expect(r.code, r.out).toBe(0)
  })

  it('keeps a clone git cannot read, and says it could not be checked', () => {
    const m = machine()
    writeFileSync(join(m.clone, '.git', 'HEAD'), 'broken\n')
    const r = uninstall(m)
    expect(existsSync(join(m.clone, 'README.md')), r.out).toBe(true)
    expect(r.out).toContain(`kept the Chronos clone at ${m.clone}: Talos could not check it for changes of yours (`)
    expect(r.code, r.out).toBe(0)
  })

  it('run from a folder with no apps/chronos beside it, uses the recorded Chronos for the check, and without one keeps the clone', () => {
    const m = machine()
    const kit = join(m.sb.root, 'copy')
    cpSync(join(KIT, 'scripts'), join(kit, 'scripts'), { recursive: true })
    cpSync(join(KIT, 'uninstall.sh'), join(kit, 'uninstall.sh'))
    const r = uninstall(m, [], kit)
    expect(existsSync(m.clone), r.out).toBe(true)
    expect(r.out).toContain('could not check it for changes of yours (')
    config(m, 'talos', 'chronos-dir', `${join(REPO, 'apps', 'chronos')}\n`)
    const again = uninstall(m, [], kit)
    expect(existsSync(m.clone), again.out).toBe(false)
  })
})
