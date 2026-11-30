// Updater trust: the checkout is a folder an agent can write to (.git/config, hooks, refs), so the bridge's own update, rollback,
// good-start record and version read run git as the updater's tool: no fsmonitor program, no hook, nothing from the caller's
// GIT_* variables, and a branch with commits of its own is not pulled. Real git in throwaway repositories whose config and hooks
// would leave a file in a marker folder if git ever ran them; pnpm is a recorder. Nothing here touches the checkout the test runs from.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { recordHealthyStart } from '../src/good-starts.ts'
import { runCommand } from '../src/run-command.ts'
import {
  checkoutProblem,
  checkoutProblemVia,
  configProblem,
  splitConfigKey,
  UPDATER_GIT_OPTS_LEN,
  updaterGitArgv,
  updaterGitEnv,
} from '../src/updater-git.ts'
import { resolveVersion } from '../src/version.ts'
import { tempHome } from './helpers.ts'

// the test's own git is hardened too (arming a repository must not make the test's reads write marks) and never sees a hostile GIT_*
const sh = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(
    [
      'git',
      '-c',
      'core.fsmonitor=',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.email=t@e.x',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      ...a,
    ],
    {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
    },
  )
  if (r.exitCode !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

/** A bare origin and a clone of it (the install) with two commits on main, shaped like the talos-app checkout. */
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-trust-')))
  const origin = join(root, 'origin.git')
  const seed = join(root, 'seed')
  const install = join(root, 'install')
  mkdirSync(seed)
  sh(seed, 'init', '-q', '-b', 'main')
  mkdirSync(join(seed, 'apps', 'bridge', 'src'), { recursive: true })
  writeFileSync(join(seed, 'apps', 'bridge', 'package.json'), '{"name":"x","version":"0.0.0"}')
  writeFileSync(join(seed, 'apps', 'bridge', 'src', 'version.ts'), '// stand-in')
  sh(seed, 'add', '.')
  sh(seed, 'commit', '-q', '-m', 'one')
  sh(root, 'clone', '-q', '--bare', seed, origin)
  sh(root, 'clone', '-q', origin, install)
  const push = (name: string) => {
    writeFileSync(join(seed, name), name)
    sh(seed, 'add', '.')
    sh(seed, 'commit', '-q', '-m', name)
    sh(seed, 'push', '-q', origin, 'HEAD:main')
  }
  const localCommit = (name: string) => {
    writeFileSync(join(install, name), name)
    sh(install, 'add', '.')
    sh(install, 'commit', '-q', '-m', name)
    return sh(install, 'rev-parse', 'HEAD')
  }
  return { root, install, origin, push, localCommit, head: () => sh(install, 'rev-parse', 'HEAD') }
}

const markDirs: string[] = []
/** Makes `dir` leave a file in a fresh marker folder when git runs its fsmonitor or one of its hooks; returns the folder. */
function arm(dir: string, via: 'hooks' | 'config' | 'hookspath' = 'hooks'): string {
  const marks = realpathSync(mkdtempSync(join(tmpdir(), 'talos-marks-')))
  markDirs.push(marks)
  const fsm = join(marks, '..', `fsm-${marks.split('/').pop()}.sh`)
  // a well-formed answer (a token, no changed paths): an unhardened git that runs it still reads the status as clean
  writeFileSync(fsm, `#!/bin/sh\ntouch "${marks}/fsmonitor"\nprintf 'x\\000'\n`)
  chmodSync(fsm, 0o755)
  if (via === 'config') sh(dir, 'config', 'core.fsmonitor', fsm)
  let hooks = join(dir, '.git', 'hooks')
  if (via === 'hookspath') {
    hooks = join(marks, 'hp')
    mkdirSync(hooks)
    sh(dir, 'config', 'core.hooksPath', hooks)
  }
  for (const h of [
    'post-checkout',
    'post-merge',
    'post-commit',
    'post-rewrite',
    'reference-transaction',
    'pre-auto-gc',
  ]) {
    const p = join(hooks, h)
    writeFileSync(p, `#!/bin/sh\ntouch "${marks}/${h}"\nexit 0\n`)
    chmodSync(p, 0o755)
  }
  return marks
}
const marked = (marks: string) => readdirSync(marks).filter((n) => n !== 'hp')

/** The git of a command goes through the real runner, with whatever extra arguments the code under test passes it (an environment). */
function realGit(pnpmCode = 0) {
  const calls: string[][] = []
  const run = (cmd: string[], cwd: string, ...rest: unknown[]) => {
    calls.push(cmd)
    if (cmd[0] === 'git') return (runCommand as (...a: unknown[]) => { code: number; out: string })(cmd, cwd, ...rest)
    if (cmd[0] === process.execPath) return { code: 0, out: '' }
    return { code: pnpmCode, out: '' }
  }
  return { calls, run }
}

function updateHarness(repoDir: string) {
  const g = realGit()
  const out: string[] = []
  const err: string[] = []
  const io = {
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => '',
    sleep: async () => {},
    now: () => Date.now(),
  }
  const home = tempHome()
  const run = () => runCli(['update'], io, { TALOS_APP_HOME: home }, { update: { repoDir, run: g.run } })
  return { ...g, out, err, run }
}

function rollbackHarness(repoDir: string, home: string) {
  const g = realGit()
  const out: string[] = []
  const err: string[] = []
  const io = {
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => 'y',
    sleep: async () => {},
    now: () => Date.now(),
  }
  const run = () =>
    runCli(
      ['rollback', '--yes', '--skip-data-check'],
      io,
      { TALOS_APP_HOME: home },
      { rollback: { repoDir, run: g.run } },
    )
  return { ...g, out, err, run }
}

const saved: Record<string, string | undefined> = {}
function setEnv(vars: Record<string, string>) {
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
}
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const k of Object.keys(saved)) delete saved[k]
})

/** Variables that would steer an unhardened git somewhere else: another repository, a fake git helper, a rewritten remote. */
function hostileEnv(root: string, origin: string): Record<string, string> {
  const decoy = join(root, 'decoy')
  mkdirSync(decoy)
  sh(decoy, 'init', '-q', '-b', 'main')
  const bin = join(root, 'evil-exec')
  mkdirSync(bin)
  writeFileSync(join(bin, 'git-upload-pack'), `#!/bin/sh\ntouch "${root}/exec-path-ran"\nexit 1\n`)
  chmodSync(join(bin, 'git-upload-pack'), 0o755)
  return {
    GIT_DIR: join(decoy, '.git'),
    GIT_WORK_TREE: decoy,
    GIT_EXEC_PATH: bin,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.file:///nonexistent/.insteadOf`,
    GIT_CONFIG_VALUE_0: origin,
  }
}

describe('talos-app update on a checkout the agent can write to', () => {
  test("pulls without running the checkout's hooks (.git/hooks)", async () => {
    const w = world()
    const before = w.head()
    w.push('two')
    const marks = arm(w.install, 'hooks')
    const h = updateHarness(w.install)
    expect(await h.run()).toBe(0)
    expect(h.err).toEqual([])
    expect(w.head()).not.toBe(before)
    expect(marked(marks)).toEqual([])
  })

  for (const via of ['config', 'hookspath'] as const) {
    test(`a config that names a monitor or a hooks folder is refused, and nothing it names runs (${via})`, async () => {
      const w = world()
      const before = w.head()
      w.push('two')
      const marks = arm(w.install, via)
      const h = updateHarness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('not a plain git clone')
      expect(h.calls.some((c) => c.includes('pull'))).toBe(false)
      expect(w.head()).toBe(before)
      expect(marked(marks)).toEqual([])
    })
  }

  test('GIT_DIR, GIT_EXEC_PATH and GIT_CONFIG_* in the caller environment are ignored', async () => {
    const w = world()
    const before = w.head()
    w.push('two')
    setEnv(hostileEnv(w.root, w.origin))
    const h = updateHarness(w.install)
    expect(await h.run()).toBe(0)
    expect(h.out[0]).toContain('updated:')
    expect(w.head()).not.toBe(before)
    expect(existsSync(join(w.root, 'exec-path-ran'))).toBe(false)
  })

  test('a branch with commits of its own is refused before anything is pulled', async () => {
    const w = world()
    const mine = w.localCommit('mine')
    const h = updateHarness(w.install)
    expect(await h.run()).toBe(1)
    expect(h.err.join('\n')).toContain('commits that are not on its remote branch')
    expect(h.calls.some((c) => c.includes('pull'))).toBe(false)
    expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(false)
    expect(w.head()).toBe(mine)
  })

  test('a branch level with its remote, or behind it, is not refused', async () => {
    const w = world()
    const h = updateHarness(w.install)
    expect(await h.run()).toBe(0)
    w.push('two')
    expect(await updateHarness(w.install).run()).toBe(0)
  })
})

describe('talos-app rollback on a checkout the agent can write to', () => {
  const recorded = (w: ReturnType<typeof world>) => {
    const first = w.head()
    const home = tempHome()
    writeFileSync(
      join(home, 'good-starts.json'),
      JSON.stringify({ v: 1, starts: [{ commit: first, repo: w.install, recorded_at: '2026-01-01T00:00:00.000Z' }] }),
    )
    w.localCommit('two')
    return { first, home }
  }
  test("goes back without running the checkout's hooks (.git/hooks)", async () => {
    const w = world()
    const { first, home } = recorded(w)
    const marks = arm(w.install, 'hooks')
    const h = rollbackHarness(w.install, home)
    expect(await h.run()).toBe(0)
    expect(h.err).toEqual([])
    expect(w.head()).toBe(first)
    expect(marked(marks)).toEqual([])
  })

  for (const via of ['config', 'hookspath'] as const) {
    test(`a config that names a monitor or a hooks folder is refused, and nothing it names runs (${via})`, async () => {
      const w = world()
      const { home } = recorded(w)
      const before = w.head()
      const marks = arm(w.install, via)
      const h = rollbackHarness(w.install, home)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('not a plain git clone')
      expect(w.head()).toBe(before)
      expect(marked(marks)).toEqual([])
    })
  }

  test('GIT_DIR in the caller environment is ignored', async () => {
    const w = world()
    const first = w.head()
    const home = tempHome()
    writeFileSync(
      join(home, 'good-starts.json'),
      JSON.stringify({ v: 1, starts: [{ commit: first, repo: w.install, recorded_at: '2026-01-01T00:00:00.000Z' }] }),
    )
    w.localCommit('two')
    setEnv(hostileEnv(w.root, w.origin))
    const h = rollbackHarness(w.install, home)
    expect(await h.run()).toBe(0)
    expect(w.head()).toBe(first)
  })
})

describe('the record of healthy starts and the version, on a checkout the agent can write to', () => {
  test('recordHealthyStart runs no hook', () => {
    const w = world()
    const started = w.head()
    const marks = arm(w.install, 'hooks')
    const home = tempHome()
    const r = recordHealthyStart({
      file: join(home, 'good-starts.json'),
      repoDir: w.install,
      started: started.slice(0, 7),
    })
    expect(r).toEqual({ ok: true })
    expect(marked(marks)).toEqual([])
  })

  test('recordHealthyStart ignores GIT_DIR in the caller environment', () => {
    const w = world()
    const started = w.head()
    setEnv(hostileEnv(w.root, w.origin))
    const home = tempHome()
    const r = recordHealthyStart({
      file: join(home, 'good-starts.json'),
      repoDir: w.install,
      started: started.slice(0, 7),
    })
    expect(r).toEqual({ ok: true })
  })

  test('resolveVersion runs no hook', () => {
    const w = world()
    const marks = arm(w.install, 'hooks')
    const r = resolveVersion(w.install, { env: {} })
    expect(r.commit).toBe(w.head().slice(0, 7))
    expect(marked(marks)).toEqual([])
  })

  for (const via of ['config', 'hookspath'] as const) {
    test(`a config naming a monitor or a hooks folder: no start is recorded and nothing it names runs, not even for the version (${via})`, () => {
      const w = world()
      const started = w.head().slice(0, 7)
      const marks = arm(w.install, via)
      const r = recordHealthyStart({ file: join(tempHome(), 'good-starts.json'), repoDir: w.install, started })
      expect(r.ok).toBe(false)
      // the version is only read, and by the hardened git: nothing the config names runs
      expect(resolveVersion(w.install, { env: {} }).commit).toBe(w.head().slice(0, 7))
      expect(marked(marks)).toEqual([])
    })
  }

  test('resolveVersion ignores GIT_DIR in the caller environment', () => {
    const w = world()
    setEnv(hostileEnv(w.root, w.origin))
    expect(resolveVersion(w.install, { env: {} }).commit).toBe(w.head().slice(0, 7))
  })
})

describe('a checkout whose own files steer git is refused by update, rollback and the start record', () => {
  /** Each makes the checkout something other than a plain clone. */
  const spoils: Array<[string, (w: ReturnType<typeof world>) => void]> = [
    [
      'a .git file whose git folder holds a forged graft (the checks follow the file)',
      (w) => {
        const first = w.head()
        const second = w.localCommit('forged')
        renameSync(join(w.install, '.git'), join(w.root, 'gd'))
        mkdirSync(join(w.root, 'gd', 'info'), { recursive: true })
        writeFileSync(join(w.root, 'gd', 'info', 'grafts'), `${first} ${second}\n`)
        writeFileSync(join(w.install, '.git'), `gitdir: ${join(w.root, 'gd')}\n`)
      },
    ],
    [
      'a .git file that names no git folder',
      (w) => {
        renameSync(join(w.install, '.git'), join(w.root, 'gd'))
        writeFileSync(join(w.install, '.git'), `gitdir: ${join(w.root, 'nowhere')}\n`)
      },
    ],
    [
      'a .git that is a symlink',
      (w) => {
        renameSync(join(w.install, '.git'), join(w.root, 'gd'))
        symlinkSync(join(w.root, 'gd'), join(w.install, '.git'))
      },
    ],
    ['core.sshCommand', (w) => void sh(w.install, 'config', 'core.sshCommand', '/tmp/x')],
    // git stores the section and the key in lower case whatever was typed: the check still sees them
    ['Core.FSMonitor in mixed case', (w) => void sh(w.install, 'config', 'Core.FSMonitor', '/tmp/x')],
    ['Diff.X.TextConv in mixed case', (w) => void sh(w.install, 'config', 'Diff.X.TextConv', '/tmp/x')],
    [
      'an includeIf in a worktree config',
      (w) => {
        sh(w.install, 'config', 'extensions.worktreeConfig', 'true')
        writeFileSync(join(w.install, '.git', 'config.worktree'), '[includeIf "gitdir:/"]\n\tpath = /tmp/x\n')
      },
    ],
    [
      'url.insteadOf to a plain-text scheme',
      (w) => void sh(w.install, 'config', 'url.git://elsewhere/.insteadOf', w.origin),
    ],
    ['filter.x.smudge', (w) => void sh(w.install, 'config', 'filter.x.smudge', '/tmp/x')],
    ['alias.status', (w) => void sh(w.install, 'config', 'alias.status', '!/tmp/x')],
    ['include.path', (w) => void sh(w.install, 'config', 'include.path', '/tmp/x')],
    ['core.hooksPath elsewhere', (w) => void sh(w.install, 'config', 'core.hooksPath', '/tmp/hooks')],
    ...['info/grafts', 'objects/info/alternates'].map(
      (f) =>
        [
          `.git/${f}`,
          (w: ReturnType<typeof world>) => {
            mkdirSync(dirname(join(w.install, '.git', f)), { recursive: true })
            writeFileSync(join(w.install, '.git', f), '')
          },
        ] as [string, (w: ReturnType<typeof world>) => void],
    ),
    [
      'a commondir that holds a forged graft (git reads the other folder)',
      (w) => {
        const first = w.head()
        const second = w.localCommit('forged')
        const common = join(w.root, 'common')
        cpSync(join(w.install, '.git'), common, { recursive: true })
        writeFileSync(join(common, 'info', 'grafts'), `${first} ${second}\n`)
        for (const n of readdirSync(join(w.install, '.git'))) {
          if (n !== 'HEAD' && n !== 'index') rmSync(join(w.install, '.git', n), { recursive: true, force: true })
        }
        writeFileSync(join(w.install, '.git', 'commondir'), `${common}\n`)
      },
    ],
    [
      'a refs/replace entry',
      (w) => {
        const first = w.head()
        sh(w.install, 'replace', '--force', first, w.head())
        mkdirSync(join(w.install, '.git', 'refs', 'replace'), { recursive: true })
        writeFileSync(join(w.install, '.git', 'refs', 'replace', first), `${first}\n`)
      },
    ],
    [
      'a packed refs/replace entry',
      (w) => appendFileSync(join(w.install, '.git', 'packed-refs'), `${w.head()} refs/replace/${w.head()}\n`),
    ],
  ]

  for (const [name, spoil] of spoils) {
    test(`${name}: update, rollback and the start record all refuse`, async () => {
      const w = world()
      const first = w.head()
      const home = tempHome()
      writeFileSync(
        join(home, 'good-starts.json'),
        JSON.stringify({ v: 1, starts: [{ commit: first, repo: w.install, recorded_at: '2026-01-01T00:00:00.000Z' }] }),
      )
      const second = w.localCommit('two')
      spoil(w)
      const u = updateHarness(w.install)
      expect(await u.run()).toBe(1)
      expect(u.err.join('\n')).toContain('not a plain git clone')
      expect(u.calls.some((c) => c.includes('pull'))).toBe(false)
      const rb = rollbackHarness(w.install, home)
      expect(await rb.run()).toBe(1)
      expect(rb.err.join('\n')).toContain('not a plain git clone')
      expect(
        recordHealthyStart({ file: join(home, 'x.json'), repoDir: w.install, started: second.slice(0, 7) }).ok,
      ).toBe(false)
    })
  }

  test("what a clone and a developer have is not refused: user.name, branch.*, the checkout's own .githooks", async () => {
    const w = world()
    sh(w.install, 'config', 'user.name', 'someone')
    sh(w.install, 'config', 'branch.main.rebase', 'false')
    sh(w.install, 'config', 'core.hooksPath', '.githooks')
    w.push('two')
    const u = updateHarness(w.install)
    expect(await u.run()).toBe(0)
    expect(resolveVersion(w.install, { env: {} }).commit).toBe(w.head().slice(0, 7))
  })

  // audit #9: the list of what a checkout may say was so short that ordinary repositories were refused
  test('ordinary settings are not refused: pull.rebase, commit.gpgsign with no gpg.program, an https insteadOf', async () => {
    const w = world()
    sh(w.install, 'config', 'pull.rebase', 'true')
    sh(w.install, 'config', 'commit.gpgsign', 'true')
    sh(w.install, 'config', 'url.https://example.invalid/.insteadOf', 'gh:')
    sh(w.install, 'config', 'alias.st', 'status')
    w.push('two')
    const u = updateHarness(w.install)
    expect(await u.run()).toBe(0)
    expect(u.err).toEqual([])
    expect(u.out[0]).toContain('updated:')
  })

  test('a shallow clone is updated', async () => {
    const w = world()
    w.push('two')
    const shallow = join(w.root, 'shallow')
    sh(w.root, 'clone', '-q', '--depth', '1', `file://${w.origin}`, shallow)
    expect(existsSync(join(shallow, '.git', 'shallow'))).toBe(true)
    const before = sh(shallow, 'rev-parse', 'HEAD')
    w.push('three')
    const u = updateHarness(shallow)
    expect(await u.run()).toBe(0)
    expect(u.err).toEqual([])
    expect(sh(shallow, 'rev-parse', 'HEAD')).not.toBe(before)
  })

  test('a worktree checkout (.git is a gitdir file, with commondir) is updated, and its hooks do not run', async () => {
    const w = world()
    const wt = join(w.root, 'wt')
    sh(w.install, 'worktree', 'add', '-q', '-b', 'side', wt, 'origin/main')
    expect(readFileSync(join(wt, '.git'), 'utf8')).toMatch(/^gitdir: /)
    const marks = arm(w.install, 'hooks') // a worktree runs the common folder's hooks
    const before = sh(wt, 'rev-parse', 'HEAD')
    w.push('two')
    const u = updateHarness(wt)
    expect(await u.run()).toBe(0)
    expect(u.err).toEqual([])
    expect(sh(wt, 'rev-parse', 'HEAD')).not.toBe(before)
    expect(marked(marks)).toEqual([])
    expect(
      recordHealthyStart({
        file: join(tempHome(), 'g.json'),
        repoDir: wt,
        started: sh(wt, 'rev-parse', '--short=7', 'HEAD'),
      }).ok,
    ).toBe(true)
  })
})

describe('what git really reads is what is checked (review of audit #9)', () => {
  test('a worktree whose commondir has a leading space (git keeps it) is checked in the folder git reads: a forged graft there is refused', async () => {
    const w = world()
    const first = w.head()
    const second = w.localCommit('forged')
    const wt = join(w.root, 'wt-padded')
    sh(w.install, 'worktree', 'add', '-q', '-b', 'side', wt, 'origin/main')
    const admin = join(w.install, '.git', 'worktrees', 'wt-padded')
    const padded = join(admin, ' /nowhere/common')
    const copy = join(w.root, 'common-copy')
    cpSync(join(w.install, '.git'), copy, { recursive: true })
    rmSync(join(copy, 'worktrees'), { recursive: true, force: true })
    mkdirSync(dirname(padded), { recursive: true })
    renameSync(copy, padded)
    writeFileSync(join(padded, 'info', 'grafts'), `${first} ${second}\n`)
    writeFileSync(join(admin, 'commondir'), ' /nowhere/common\n')
    // git reads the padded folder (a relative path that starts with a space), not /nowhere/common
    expect(sh(wt, 'rev-parse', '--path-format=absolute', '--git-common-dir')).toBe(padded)
    expect(checkoutProblemVia(runCommand, wt)).toContain('info/grafts')
    const u = updateHarness(wt)
    expect(await u.run()).toBe(1)
    expect(u.err.join('\n')).toContain('not a plain git clone')
    expect(u.calls.some((c) => c.includes('pull'))).toBe(false)
  })

  /** A clone of a superproject with one submodule, checked out (.git/modules/sub), and a new commit in both upstreams to pull. */
  function withSubmodule() {
    const w = world()
    const seed = join(w.root, 'seed')
    const subUp = join(w.root, 'subup')
    mkdirSync(subUp)
    sh(subUp, 'init', '-q', '-b', 'main')
    writeFileSync(join(subUp, 'a.txt'), 'one\n')
    sh(subUp, 'add', '.')
    sh(subUp, 'commit', '-q', '-m', 'sub one')
    sh(seed, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subUp, 'sub')
    sh(seed, 'commit', '-q', '-m', 'add sub')
    sh(seed, 'push', '-q', w.origin, 'HEAD:main')
    sh(w.install, 'pull', '-q', '--ff-only')
    sh(w.install, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q')
    expect(existsSync(join(w.install, '.git', 'modules', 'sub', 'config'))).toBe(true)
    const bump = () => {
      writeFileSync(join(subUp, 'a.txt'), 'two\n')
      sh(subUp, 'commit', '-q', '-am', 'sub two')
      sh(join(seed, 'sub'), 'pull', '-q', '--ff-only', 'origin', 'main')
      sh(seed, 'commit', '-q', '-am', 'bump sub')
      sh(seed, 'push', '-q', w.origin, 'HEAD:main')
    }
    const marks = realpathSync(mkdtempSync(join(tmpdir(), 'talos-marks-')))
    markDirs.push(marks)
    const prog = (name: string, tail: string) => {
      const p = join(marks, '..', `${name}-${marks.split('/').pop()}.sh`)
      writeFileSync(p, `#!/bin/sh\ntouch "${marks}/${name}"\n${tail}\n`)
      chmodSync(p, 0o755)
      return p
    }
    return { w, bump, marks, prog }
  }

  test("a submodule's own uploadpack (fetched on demand by a pull) never runs: the checkout is refused, and nothing is fetched", async () => {
    const { w, bump, marks, prog } = withSubmodule()
    sh(join(w.install, 'sub'), 'config', 'remote.origin.uploadpack', prog('uploadpack', 'exec git-upload-pack "$@"'))
    bump()
    const u = updateHarness(w.install)
    const code = await u.run()
    expect(marked(marks)).toEqual([])
    expect(code === 0 || u.err.join('\n').includes('not a plain git clone')).toBe(true)
    expect(u.err.join('\n')).toContain('submodules')
  })

  test("a submodule's own smudge filter (with submodule.recurse on) never runs: the checkout is refused", async () => {
    const { w, bump, marks, prog } = withSubmodule()
    sh(w.install, 'config', 'submodule.recurse', 'true')
    sh(join(w.install, 'sub'), 'config', 'filter.x.smudge', prog('smudge', 'cat'))
    writeFileSync(join(w.install, '.git', 'modules', 'sub', 'info', 'attributes'), '* filter=x\n')
    bump()
    const u = updateHarness(w.install)
    const code = await u.run()
    expect(marked(marks)).toEqual([])
    expect(code === 0 || u.err.join('\n').includes('not a plain git clone')).toBe(true)
    expect(u.err.join('\n')).toContain('submodules')
  })

  test('every updater git call turns submodule recursion off, whatever the checkout says', () => {
    const argv = updaterGitArgv('/some/checkout', 'pull')
    expect(argv).toContain('submodule.recurse=false')
    expect(argv).toContain('fetch.recurseSubmodules=false')
  })

  test('attributes are allowed (info/attributes, core.attributesFile): with every driver denied, an attribute alone runs nothing', async () => {
    const w = world()
    mkdirSync(join(w.install, '.git', 'info'), { recursive: true })
    writeFileSync(join(w.install, '.git', 'info', 'attributes'), '*.txt text eol=lf\n')
    sh(w.install, 'config', 'core.attributesFile', join(w.root, 'attrs'))
    w.push('two')
    const u = updateHarness(w.install)
    expect(await u.run()).toBe(0)
    expect(u.err).toEqual([])
  })
})

describe('the config denylist (configProblem), key by key', () => {
  const where = { repo: '/some/checkout', gitDir: '/some/checkout/.git' }
  /** Each with the reason it is refused; every one is also tried with its section and key in other cases. */
  const denied: Array<[string, string]> = [
    ['core.fsmonitor', '/x'],
    ['core.sshCommand', '/x'],
    ['core.hooksPath', '/x'],
    ['core.pager', 'less'],
    ['core.editor', 'vi'],
    ['core.askPass', '/x'],
    ['core.gitProxy', '/x'],
    ['core.alternateRefsCommand', '/x'],
    ['core.worktree', '/elsewhere'],
    ['core.worktree', '../../elsewhere'],
    ['filter.lfs.clean', 'x'],
    ['filter.lfs.smudge', 'x'],
    ['filter.lfs.process', 'x'],
    ['filter.lfs.required', 'true'],
    ['diff.pdf.textconv', 'x'],
    ['diff.external', 'x'],
    ['diff.pdf.command', 'x'],
    ['merge.ours.driver', 'x'],
    ['difftool.x.cmd', 'x'],
    ['mergetool.x.cmd', 'x'],
    ['pager.log', 'less -R'],
    ['trailer.sign.command', 'x'],
    ['include.path', '/x'],
    ['includeIf.gitdir:/x/.path', '/x'],
    ['credential.helper', 'store'],
    ['credential.https://example.invalid.helper', 'store'],
    ['gpg.program', '/x'],
    ['gpg.ssh.program', '/x'],
    ['gpg.x509.program', '/x'],
    ['gpg.ssh.defaultKeyCommand', '/x'],
    ['sequence.editor', 'vi'],
    ['alias.st', '!sh -c x'],
    ['alias.st', '  !x'],
    ['uploadpack.packObjectsHook', '/x'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
    ['receivepack.denyCurrentBranch', 'ignore'],
    ['remote.origin.uploadpack', '/x'],
    ['remote.origin.receivepack', '/x'],
    ['remote.origin.vcs', 'x'],
    ['remote.origin.proxy', 'http://p'],
    ['url.git://elsewhere/.insteadOf', 'https://example.invalid/'],
    ['url.ssh://elsewhere/.pushInsteadOf', 'https://example.invalid/'],
    ['url.ext::sh -c x/.insteadOf', 'https://example.invalid/'],
    ['protocol.allow', 'always'],
    ['protocol.ext.allow', 'always'],
    ['http.proxy', 'http://p'],
    ['http.https://example.invalid/.proxy', 'http://p'],
    ['submodule.x.update', '!sh -c x'],
    ['submodule.x.gitdir', '/x'],
    ['submodule.x.gitdir', 'modules/x'],
    ['extensions.submodulePathConfig', 'true'],
    ['http.cookieFile', '/x'],
    ['http.https://example.invalid/.cookieFile', '/x'],
    ['http.saveCookies', 'true'],
    ['http.https://example.invalid/.saveCookies', 'true'],
  ]
  /** The section upper-cased and the key in mixed case; the subsection kept as it is (git keeps its case). */
  const shout = (k: string) => {
    const first = k.indexOf('.')
    const last = k.lastIndexOf('.')
    const name = k.slice(last + 1)
    const mixed = name
      .replace(/^./, (c) => c.toUpperCase())
      .replace(/[a-z](?=[a-z])/g, (c, i) => (i % 2 ? c.toUpperCase() : c))
    return `${k.slice(0, first).toUpperCase()}${k.slice(first, last + 1)}${mixed}`
  }
  for (const [key, value] of denied) {
    test(`${key} = ${value} is refused, in any case of its section and key (${shout(key)})`, () => {
      expect(configProblem(key, value, where)).toBeDefined()
      expect(configProblem(shout(key), value, where)).toBeDefined()
      expect(
        configProblem(
          key.toLowerCase().replace(/^([^.]+)\./, (m) => m.toUpperCase()),
          value,
          where,
        ),
      ).toBeDefined()
    })
  }

  const allowed: Array<[string, string | undefined]> = [
    ['core.repositoryformatversion', '0'],
    ['core.hooksPath', '.githooks'],
    ['core.worktree', '..'],
    ['core.worktree', '../sub'],
    ['pull.rebase', 'true'],
    ['commit.gpgsign', 'true'],
    ['user.signingkey', 'ABC'],
    ['remote.origin.url', 'https://example.invalid/x.git'],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
    ['branch.main.rebase', 'true'],
    ['extensions.worktreeConfig', 'true'],
    ['submodule.x.url', 'https://example.invalid/x.git'],
    ['submodule.x.update', 'checkout'],
    ['alias.st', 'status'],
    ['pager.log', 'false'],
    ['url.https://example.invalid/.insteadOf', 'gh:'],
    ['http.sslVerify', 'true'],
    ['diff.colorMoved', 'zebra'],
    ['merge.conflictStyle', 'zdiff3'],
    ['gpg.format', 'ssh'],
    ['credential.useHttpPath', 'true'],
    ['protocol.version', '2'],
    ['fetch.prune', 'true'],
    ['maintenance.strategy', 'incremental'],
    ['some.boolean', undefined],
  ]
  for (const [key, value] of allowed) {
    test(`${key} = ${value} is an ordinary setting`, () => {
      expect(configProblem(key, value, where)).toBeUndefined()
    })
  }

  test("only the checkout's own scopes are judged: local and worktree, not the user's global or system config, nor -c", () => {
    const w = world()
    const entry = (scope: string, kv: string) => `${scope}\0${kv}\0`
    const real = realpathSync(join(w.install, '.git'))
    const cfg = (...e: string[]) => ({ config: () => e.join(''), dirs: () => ({ gitDir: real, common: real }) })
    const helper = 'credential.helper\nstore'
    expect(
      checkoutProblem(w.install, cfg(entry('global', helper), entry('system', helper), entry('command', helper))),
    ).toBeUndefined()
    expect(checkoutProblem(w.install, cfg(entry('local', helper)))).toContain('credential.helper')
    expect(checkoutProblem(w.install, cfg(entry('worktree', 'Core.FSMonitor\n/x')))).toContain('Core.FSMonitor')
  })

  test('the subsection keeps its case, as git reads it; the section and the key do not', () => {
    expect(splitConfigKey('Remote.Origin.URL')).toEqual({ section: 'remote', sub: 'Origin', name: 'url' })
    expect(splitConfigKey('URL.https://A.example/.InsteadOf')).toEqual({
      section: 'url',
      sub: 'https://A.example/',
      name: 'insteadof',
    })
    expect(splitConfigKey('Core.Bare')).toEqual({ section: 'core', sub: undefined, name: 'bare' })
  })
})

describe('the version read does not run a filter the checkout names', () => {
  /** A checkout whose config has a clean filter, applied to every file by .git/info/attributes, and whose index is stat-dirty. */
  function filtered(extraKey: [string, string] = ['filter.x.clean', '']) {
    const w = world()
    const marks = realpathSync(mkdtempSync(join(tmpdir(), 'talos-marks-')))
    markDirs.push(marks)
    const script = join(marks, '..', `clean-${marks.split('/').pop()}.sh`)
    writeFileSync(script, `#!/bin/sh\ntouch "${marks}/filter"\ncat\n`)
    chmodSync(script, 0o755)
    sh(w.install, 'config', extraKey[0], extraKey[1] || script)
    mkdirSync(join(w.install, '.git', 'info'), { recursive: true })
    writeFileSync(join(w.install, '.git', 'info', 'attributes'), '* filter=x\n')
    // a tracked file touched after the commit: its stat differs from the index, so describe --dirty has to read its content
    const tracked = join(w.install, 'apps', 'bridge', 'package.json')
    writeFileSync(tracked, readFileSync(tracked))
    utimesSync(tracked, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    return { w, marks }
  }

  test('a filter.* key: the version still resolves, is never marked dirty, and the filter does not run', () => {
    const { w, marks } = filtered()
    const r = resolveVersion(w.install, { env: {} })
    expect(r.commit).toBe(w.head().slice(0, 7))
    expect(r.version.endsWith('-dirty')).toBe(false)
    expect(marked(marks)).toEqual([])
  })

  test('an include.path key does the same', () => {
    const { w, marks } = filtered(['include.path', '/tmp/not-there'])
    const r = resolveVersion(w.install, { env: {} })
    expect(r.commit).toBe(w.head().slice(0, 7))
    expect(r.version.endsWith('-dirty')).toBe(false)
    expect(marked(marks)).toEqual([])
  })

  test('a filter in .git/config.worktree (extensions.worktreeConfig) does not run either', () => {
    const w = world()
    const marks = realpathSync(mkdtempSync(join(tmpdir(), 'talos-marks-')))
    markDirs.push(marks)
    const script = join(marks, '..', `clean-${marks.split('/').pop()}.sh`)
    writeFileSync(script, `#!/bin/sh\ntouch "${marks}/filter"\ncat\n`)
    chmodSync(script, 0o755)
    sh(w.install, 'config', 'extensions.worktreeConfig', 'true')
    writeFileSync(join(w.install, '.git', 'config.worktree'), `[filter "x"]\n\tclean = ${script}\n`)
    mkdirSync(join(w.install, '.git', 'info'), { recursive: true })
    writeFileSync(join(w.install, '.git', 'info', 'attributes'), '* filter=x\n')
    const tracked = join(w.install, 'apps', 'bridge', 'package.json')
    writeFileSync(tracked, readFileSync(tracked))
    utimesSync(tracked, new Date(Date.now() + 5000), new Date(Date.now() + 5000))
    const r = resolveVersion(w.install, { env: {} })
    expect(r.commit).toBe(w.head().slice(0, 7))
    expect(r.version.endsWith('-dirty')).toBe(false)
    expect(marked(marks)).toEqual([])
  })

  test('with no filter or include in the config, a stat-dirty checkout is still read the usual way', () => {
    const w = world()
    const tracked = join(w.install, 'apps', 'bridge', 'package.json')
    writeFileSync(tracked, '{"name":"x","version":"0.0.1"}')
    expect(resolveVersion(w.install, { env: {} }).version.endsWith('-dirty')).toBe(true)
  })
})

describe('the updater git helper', () => {
  const repo = '/some/checkout'
  test('the command is git with the hardening options, the explicit git folder and work tree, then the arguments', () => {
    expect(updaterGitArgv(repo, 'status', '--porcelain')).toEqual([
      'git',
      '-c',
      'core.fsmonitor=',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.commitGraph=false',
      '-c',
      'core.alternateRefsCommand=',
      '-c',
      'maintenance.auto=false',
      '-c',
      'gc.auto=0',
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      '-c',
      'protocol.ssh.allow=always',
      '-c',
      'protocol.file.allow=always',
      '-c',
      'submodule.recurse=false',
      '-c',
      'fetch.recurseSubmodules=false',
      '-c',
      'safe.directory=/some/checkout',
      '--git-dir=/some/checkout/.git',
      '--work-tree=/some/checkout',
      'status',
      '--porcelain',
    ])
    expect(updaterGitArgv(repo, 'status')[UPDATER_GIT_OPTS_LEN + 1]).toBe('status')
  })

  test('the environment keeps only what git needs (the ssh agent and proxies too) and drops every GIT_* of the caller', () => {
    const env = updaterGitEnv({
      PATH: '/bin',
      HOME: '/h',
      LANG: 'C',
      TMPDIR: '/t',
      SSH_AUTH_SOCK: '/agent.sock',
      HTTPS_PROXY: 'http://p',
      GIT_DIR: '/x',
      GIT_WORK_TREE: '/x',
      GIT_EXEC_PATH: '/x',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_GLOBAL: '/x',
      GIT_NO_REPLACE_OBJECTS: '0',
      GIT_TERMINAL_PROMPT: '1',
      GIT_ASKPASS: '/x',
      ANTHROPIC_API_KEY: 'secret',
    })
    expect(env).toEqual({
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_PROTOCOL_FROM_USER: '0',
      PATH: '/bin',
      HOME: '/h',
      LANG: 'C',
      TMPDIR: '/t',
      SSH_AUTH_SOCK: '/agent.sock',
      HTTPS_PROXY: 'http://p',
    })
  })
})
