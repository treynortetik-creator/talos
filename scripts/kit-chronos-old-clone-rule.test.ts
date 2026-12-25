// gate-reads: kit/* scripts/install-*.sh apps/chronos/*
// Which Chronos clone counts as the one an older kit made and nobody changed (apps/chronos/old-clone.sh), and which settings that name a file in
// it are pointed at apps/chronos (old-clone-repoint.py). Both asked directly.
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GIT_PATH, git, mine, REAL, read } from './kit-chronos-old-clone-helpers.ts'
import { which } from './root-install-harness.ts'
import { BUNDLED } from './root-install-sched-harness.ts'

// ---------------------------------------------------------------- the rule itself (old-clone.sh), asked directly
/** A light clone: two files at a commit that counts as pinned, origin as the old kits left it. */
function lightClone() {
  const root = mkdtempSync(join(tmpdir(), 'x56-clone-'))
  const vendor = join(root, 'chronos')
  mkdirSync(join(vendor, 'lib'), { recursive: true })
  writeFileSync(join(vendor, 'README.md'), 'the scheduler\n')
  writeFileSync(join(vendor, 'lib', 'a.py'), 'x = 1\n')
  git(vendor, 'init', '-q', '-b', 'main')
  git(vendor, 'add', '-A')
  git(vendor, 'commit', '-q', '-m', 'pinned')
  git(vendor, 'remote', 'add', 'origin', 'https://github.com/treynortetik-creator/chronos')
  const pin = git(vendor, 'rev-parse', 'HEAD')
  git(vendor, 'update-ref', 'refs/remotes/origin/main', pin)
  return { vendor, pin }
}
type Clone = ReturnType<typeof lightClone>
const stateOf = (c: Clone, env: Record<string, string> = {}) =>
  spawnSync('bash', ['-c', '. "$1/old-clone.sh"; chronos_old_clone_state "$2"', 'x', BUNDLED, c.vendor], {
    encoding: 'utf8',
    env: {
      PATH: GIT_PATH.path,
      GIT_CONFIG_GLOBAL: '/dev/null',
      CHRONOS_TEST_MODE: '1',
      TALOS_OLD_CLONE_PINS: c.pin,
      ...env,
    },
  }).stdout.trim()

describe('old-clone.sh: which clone counts as the one the kit made', () => {
  const CHANGES: [string, (c: Clone) => void, string][] = [
    ['a file edited', mine, '1 file edited'],
    [
      'two files edited',
      (c) => {
        mine(c)
        writeFileSync(join(c.vendor, 'lib', 'a.py'), 'x = 2\n')
      },
      '2 files edited',
    ],
    ['a new file', (c) => writeFileSync(join(c.vendor, 'my-notes.txt'), 'x\n'), '1 new file'],
    [
      'a commit of its own',
      (c) => {
        mine(c)
        git(c.vendor, 'commit', '-q', '-am', 'mine')
      },
      '1 commit of your own',
    ],
    [
      'another origin',
      (c) => git(c.vendor, 'remote', 'set-url', 'origin', 'https://example.com/someone/chronos'),
      'points at another repository',
    ],
    [
      'a commit no kit pinned',
      (c) => {
        c.pin = 'f'.repeat(40)
      },
      'it is at a different version than the one Talos installed',
    ],
    [
      'a file hidden with skip-worktree',
      (c) => {
        mine(c)
        git(c.vendor, 'update-index', '--skip-worktree', 'README.md')
      },
      '1 file edited',
    ],
    [
      'a file hidden with assume-unchanged',
      (c) => {
        mine(c)
        git(c.vendor, 'update-index', '--assume-unchanged', 'README.md')
      },
      '1 file edited',
    ],
    [
      'a new file hidden in .git/info/exclude',
      (c) => {
        appendFileSync(join(c.vendor, '.git', 'info', 'exclude'), 'secret-notes.txt\n')
        writeFileSync(join(c.vendor, 'secret-notes.txt'), 'x\n')
      },
      '1 new file',
    ],
    [
      'a new file whose name only looks like a cache',
      (c) => writeFileSync(join(c.vendor, 'lib', 'hook__pycache__.py'), 'x = 1\n'),
      '1 new file',
    ],
    [
      'a cache folder that holds a file of the owner',
      (c) => {
        mkdirSync(join(c.vendor, 'lib', '__pycache__'))
        writeFileSync(join(c.vendor, 'lib', '__pycache__', 'notes.txt'), 'x')
      },
      '1 new file',
    ],
    [
      'no git data',
      (c) => renameSync(join(c.vendor, '.git'), join(c.vendor, '..', 'git-away')),
      'it is not a git copy of the scheduler',
    ],
  ]
  it.each(CHANGES)('%s: changed, and it says what', (_name, change, what) => {
    const c = lightClone()
    change(c)
    expect(stateOf(c)).toBe(`changed: ${what}`)
  })

  it('as the kit left it, with Python caches, with every usual spelling of the origin and under an insteadOf rule: unchanged', () => {
    const c = lightClone()
    expect(stateOf(c)).toBe('unchanged')
    mkdirSync(join(c.vendor, 'lib', '__pycache__'))
    writeFileSync(join(c.vendor, 'lib', '__pycache__', 'a.cpython-311.pyc'), 'x')
    writeFileSync(join(c.vendor, 'lib', 'loose.pyc'), 'x')
    const cfg = join(c.vendor, '..', 'gitconfig')
    writeFileSync(cfg, '[url "https://mirror.invalid/"]\n\tinsteadOf = https://github.com/\n')
    expect(stateOf(c, { GIT_CONFIG_GLOBAL: cfg })).toBe('unchanged')
    for (const origin of [
      'https://github.com/treynortetik-creator/chronos.git',
      'https://github.com/treynortetik-creator/chronos/',
      `git${'@'}github.com:treynortetik-creator/chronos`,
      `git${'@'}github.com:treynortetik-creator/chronos.git`,
    ]) {
      git(c.vendor, 'remote', 'set-url', 'origin', origin)
      expect(stateOf(c), origin).toBe('unchanged')
    }
  })

  it.each([
    ['status --porcelain', 'its git status could not be read'],
    ['rev-parse HEAD', 'its git data could not be read'],
  ])('a git that fails on "%s" is "unknown", not "changed"', (call, why) => {
    const c = lightClone()
    const bin = mkdtempSync(join(tmpdir(), 'x56-git-'))
    const stub = `#!/bin/sh\ncase "$*" in *"${call}"*) exit 128 ;; esac\nexec "${which('git')}" "$@"\n`
    writeFileSync(join(bin, 'git'), stub, { mode: 0o755 })
    expect(stateOf(c, { PATH: `${bin}:${GIT_PATH.path}` })).toBe(`unknown: ${why}`)
  })
})

describe('old-clone-repoint.py: settings that name a file in the old clone', () => {
  const box = () => {
    const home = mkdtempSync(join(tmpdir(), 'x56-settings-'))
    const vendor = join(home, '.local', 'share', 'talos', 'chronos')
    cpSync(join(BUNDLED, 'examples'), join(vendor, 'examples'), { recursive: true })
    writeFileSync(join(vendor, 'examples', 'x.py'), 'print(1)\n') // not shipped
    writeFileSync(join(vendor, 'examples', 'jobs.json'), 'mine\n') // shipped, and it differs here
    const files = [join(home, 'config.json'), join(home, 'jobs.json')] as const
    const go = (notify: string, commands: string[]) => {
      writeFileSync(files[0], `${JSON.stringify({ port: 1, notify, z: [1] }, null, 4)}\n`)
      writeFileSync(files[1], `${JSON.stringify(commands.map((command) => ({ id: 'a', command })))}\n`)
      const r = spawnSync('python3', [join(BUNDLED, 'old-clone-repoint.py'), vendor, BUNDLED, REAL, ...files], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', HOME: home },
      })
      expect(r.status, r.stderr).toBe(0)
      return {
        config: read(files[0]),
        commands: (JSON.parse(read(files[1])) as { command: string }[]).map((j) => j.command),
        backups: readdirSync(home).filter((n) => n.includes('.bak-')),
      }
    }
    return { vendor, go }
  }

  it('one that is shipped, spelled in full, with ~ or with $HOME, is pointed at apps/chronos; the rest of the file stays as it is', () => {
    const { vendor, go } = box()
    const r = go('~/.local/share/talos/chronos/examples/notify/macos.sh', [
      `bash ${vendor}/examples/notify/telegram.sh --quiet`,
      'sh "$HOME/.local/share/talos/chronos/examples/notify/telegram.sh" --x',
    ])
    expect(r.config).toBe(
      `${JSON.stringify({ port: 1, notify: `${REAL}/examples/notify/macos.sh`, z: [1] }, null, 4)}\n`,
    )
    expect(r.commands).toEqual([
      `bash ${REAL}/examples/notify/telegram.sh --quiet`,
      `sh "${REAL}/examples/notify/telegram.sh" --x`,
    ])
    expect(r.backups).toHaveLength(2)
  })

  it('one that is not shipped, that differs, or a path that merely contains the clone path, is left as it is', () => {
    const { vendor, go } = box()
    const notify = `/mnt/backup${vendor}/examples/notify/macos.sh`
    const commands = [`${vendor}/examples/x.py`, `${vendor}/examples/jobs.json`]
    const r = go(notify, commands)
    expect(JSON.parse(r.config).notify).toBe(notify)
    expect(r.commands).toEqual(commands)
    expect(r.backups).toEqual([])
  })
})
