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
import { checkoutProblemVia, configProblem } from '../src/updater-git.ts'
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
  for (const via of ['config', 'hookspath'] as const) {
    test(`a config that names a monitor or a hooks folder is refused, and nothing it names runs (${via})`, async () => {
      const w = world()
      const before = w.head()
      w.push('two')
      const marks = arm(w.install, via)
      const h = updateHarness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.calls.some((c) => c.includes('pull'))).toBe(false)
      expect(w.head()).toBe(before)
      expect(marked(marks)).toEqual([])
    })
  }

  test('an update ignores checkout hooks and caller Git overrides', async () => {
    const w = world()
    const before = w.head()
    w.push('two')
    const marks = arm(w.install)
    setEnv(hostileEnv(w.root, w.origin))
    const h = updateHarness(w.install)
    expect(await h.run()).toBe(0)
    expect(w.head()).not.toBe(before)
    expect(existsSync(join(w.root, 'exec-path-ran'))).toBe(false)
    expect(marked(marks)).toEqual([])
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
    expect(w.head()).toBe(first)
    expect(marked(marks)).toEqual([])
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
      'a .git that is a symlink',
      (w) => {
        renameSync(join(w.install, '.git'), join(w.root, 'gd'))
        symlinkSync(join(w.root, 'gd'), join(w.install, '.git'))
      },
    ],
    [
      'an includeIf in a worktree config',
      (w) => {
        sh(w.install, 'config', 'extensions.worktreeConfig', 'true')
        writeFileSync(join(w.install, '.git', 'config.worktree'), '[includeIf "gitdir:/"]\n\tpath = /tmp/x\n')
      },
    ],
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
      expect(u.calls.some((c) => c.includes('pull'))).toBe(false)
      const rb = rollbackHarness(w.install, home)
      expect(await rb.run()).toBe(1)
      expect(
        recordHealthyStart({ file: join(home, 'x.json'), repoDir: w.install, started: second.slice(0, 7) }).ok,
      ).toBe(false)
    })
  }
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
    ['hook.x.command', '/x'],
    ['uploadpack.packObjectsHook', '/x'],
    ['uploadpack.allowAnySHA1InWant', 'true'],
    ['remote.origin.uploadpack', '/x'],
    ['remote.origin.vcs', 'x'],
    ['remote.origin.proxy', 'http://p'],
    ['url.git://elsewhere/.insteadOf', 'https://example.invalid/'],
    ['url.ext::sh -c x/.insteadOf', 'https://example.invalid/'],
    ['protocol.allow', 'always'],
    ['protocol.ext.allow', 'always'],
    ['http.proxy', 'http://p'],
    ['submodule.x.update', '!sh -c x'],
    ['submodule.x.gitdir', '/x'],
    ['extensions.submodulePathConfig', 'true'],
    ['http.cookieFile', '/x'],
    ['http.saveCookies', 'true'],
  ]
  for (const [key, value] of denied) {
    test(`${key} cannot redirect the updater`, () => {
      expect(configProblem(key, value, where)).toBeDefined()
    })
  }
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
})
