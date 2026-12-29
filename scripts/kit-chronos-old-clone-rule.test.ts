// gate-reads: kit/* scripts/install-*.sh apps/chronos/*
// Which Chronos clone counts as the one an older kit made and nobody changed (apps/chronos/old-clone.sh), and which settings that name a file in
// it are pointed at apps/chronos (old-clone-repoint.py). Both asked directly.
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GIT_PATH, git, mine, REAL, read } from './kit-chronos-old-clone-helpers.ts'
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
  it('protects edited files hidden from git status and ignored notes', () => {
    const c = lightClone()
    expect(stateOf(c)).toBe('unchanged')
    mine(c)
    git(c.vendor, 'update-index', '--skip-worktree', 'README.md')
    expect(stateOf(c)).toMatch(/^changed:/)
    const ignored = lightClone()
    appendFileSync(join(ignored.vendor, '.git', 'info', 'exclude'), 'secret-notes.txt\n')
    writeFileSync(join(ignored.vendor, 'secret-notes.txt'), 'x\n')
    expect(stateOf(ignored)).toMatch(/^changed:/)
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
