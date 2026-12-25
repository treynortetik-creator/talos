// The owner's own git settings and the installer's commits in the agent folder (#2206): a global gitignore, commit signing or a
// failing hook never stops the install, and no file those settings kept out of an existing folder is committed. The commits are made
// by scripts/install-first-commit.sh, asked directly on a small agent folder; two whole installs show how a run ends without one.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { mac, piece, REPO, run, sandbox } from './root-install-harness.ts'

const gitIn = (dir: string, home: string, ...args: string[]) =>
  spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null' },
  }).stdout.trim()
const put = (dir: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true })
    writeFileSync(join(dir, f), text)
  }
}
const ignoreEverywhere = (home: string, rules: string) => put(home, { '.config/git/ignore': `${rules}\n` })
/** A ~/.gitconfig whose signer needs a person (a pinentry or a key touch) and has none: it fails, as gpg does without a terminal. */
const signingConfig = (home: string, more = '') => {
  const signer = join(home, 'signer')
  writeFileSync(signer, '#!/bin/sh\necho "gpg: signing failed: Inappropriate ioctl for device" >&2\nexit 2\n', {
    mode: 0o755,
  })
  put(home, {
    '.gitconfig': `[user]\n name = Alex\n email = alex@example.com\n[commit]\n gpgsign = true\n[gpg]\n program = ${signer}\n${more}`,
  })
  return join(home, '.gitconfig')
}

const PLACEHOLDER = 'the placeholder the kit ships\n'
const LOCAL = '.claude/settings.local.json'
const DIARY = 'memory/diary.private.md'
/** An agent folder as the kit leaves one, in a HOME of its own. */
function agent() {
  const home = mkdtempSync(join(tmpdir(), 'talos-first-commit-'))
  const dir = join(home, 'talos-agent')
  put(dir, {
    'CLAUDE.md': '# My agent\n',
    'memory/STATE.md': 'state\n',
    'wiki/_index.md': 'index\n',
    '.claude/settings.json': '{}\n',
    '.gitignore': '.env\n',
  })
  put(home, { 'kit/CLAUDE.md': PLACEHOLDER })
  const git = (...args: string[]) => gitIn(dir, home, ...args)
  /** The step as install.sh runs it: for a folder this run made, one that existed (`already`), or one whose install stopped part-way. */
  const commit = (was: 'new' | 'already' | 'unfinished', env: Record<string, string> = {}, cwd = home) => {
    const flags = { ALREADY: was === 'already' ? '1' : '0', UNFINISHED: was === 'unfinished' ? '1' : '0', DRY: '0' }
    const r = piece(
      'install-first-commit.sh',
      'first_commit_step; echo "NO_FIRST_COMMIT=$NO_FIRST_COMMIT"',
      { HOME: home, AGENT_DIR: dir, KIT: join(home, 'kit'), ...flags, ...env },
      { cwd },
    )
    expect(r.code, r.out).toBe(0) // whatever git says, the install goes on
    return r.out
  }
  const committed = () => git('ls-tree', '-r', '--name-only', 'HEAD').split('\n')
  return { home, dir, git, commit, committed }
}

describe('install-first-commit.sh', () => {
  it.each(['.claude/', 'CLAUDE.md', '*'])(
    "a new folder under a global gitignore with %s: the first commit holds the kit's files, once",
    (rule) => {
      const a = agent()
      ignoreEverywhere(a.home, rule)
      expect(a.commit('new')).not.toContain('left out of that commit')
      expect(a.committed()).toEqual(['.claude/settings.json', 'CLAUDE.md', 'memory/STATE.md', 'wiki/_index.md'])
      expect(a.commit('already')).toContain('already done')
      expect(a.git('rev-list', '--count', 'HEAD')).toBe('1')
      expect(readFileSync(join(a.home, '.config', 'git', 'ignore'), 'utf8')).toBe(`${rule}\n`)
    },
  )

  it('commit signing that cannot run here is passed over, and the git config stays as it was', () => {
    const a = agent()
    const cfg = signingConfig(a.home)
    const before = readFileSync(cfg, 'utf8')
    a.commit('new', { GIT_CONFIG_GLOBAL: cfg })
    expect(a.git('log', '-1', '--format=%s by %an')).toBe('day zero by Alex')
    expect(readFileSync(cfg, 'utf8')).toBe(before)
    expect(a.git('config', '--local', '--get-regexp', 'gpg|sign|exclude|user')).toBe('')
  })

  it('a git identity that is set only where the installer was started is none in the agent folder', () => {
    const a = agent()
    const work = join(a.home, 'work')
    mkdirSync(work)
    gitIn(work, a.home, 'init', '-q')
    gitIn(work, a.home, 'config', 'user.name', 'Alex Example')
    gitIn(work, a.home, 'config', 'user.email', 'alex@example.com')
    a.commit('new', {}, work)
    expect(a.git('log', '-1', '--format=%an')).toBe('Talos')
  })

  // A folder from before this run: whatever was put there since is the owner's, and the global gitignore may be what keeps a private file
  // out. What its day-zero commit already holds stays tracked; with no commit yet, all of a hidden folder is left out.
  it.each<[string, 'commit' | 'no commit', string[]]>([
    [`**/${LOCAL}`, 'commit', [LOCAL]],
    ['.claude/*', 'commit', [LOCAL]],
    ['memory', 'commit', [DIARY, 'memory/STATE.md']],
    ['*', 'commit', [LOCAL, DIARY, 'memory/STATE.md']],
    ['settings.local.json\n*.private.md\nCLAUDE.md', 'no commit', [LOCAL, DIARY]],
    ['.claude/', 'no commit', [LOCAL, '.claude/settings.json']],
    ['*', 'no commit', [LOCAL, '.claude/settings.json', DIARY, 'memory/STATE.md']],
  ])(
    'a folder that was there (%j, %s): what the global gitignore hides stays out, and that is said',
    (rule, had, leftOut) => {
      const a = agent()
      if (had === 'commit') {
        // an install that stopped before it rendered the files: its commit holds the placeholder
        writeFileSync(join(a.dir, 'CLAUDE.md'), PLACEHOLDER)
        rmSync(join(a.dir, 'memory'), { recursive: true })
        a.commit('new')
        put(a.dir, { 'CLAUDE.md': '# My agent\n', 'memory/STATE.md': 'state\n' })
      }
      put(a.dir, { [LOCAL]: '{"env":{"A":"fictional"}}\n', [DIARY]: 'fictional\n' })
      ignoreEverywhere(a.home, rule)
      expect(a.commit(had === 'commit' ? 'unfinished' : 'already')).toContain(
        'left out of that commit: what your global gitignore hides in ',
      )
      const files = a.committed()
      const all = ['CLAUDE.md', LOCAL, '.claude/settings.json', DIARY, 'memory/STATE.md']
      expect(all.filter((f) => !files.includes(f))).toEqual(leftOut)
      expect(a.git('show', 'HEAD:CLAUDE.md')).toBe('# My agent')
    },
  )

  it("the folder's own .gitignore counts, CLAUDE.md included", () => {
    const a = agent()
    appendFileSync(join(a.dir, '.gitignore'), 'CLAUDE.md\n')
    a.commit('already')
    expect(a.committed()).toEqual(['.claude/settings.json', 'memory/STATE.md', 'wiki/_index.md'])
  })

  it.each(['.claude/', '*'])(
    'a day-zero commit over the placeholder, under a global gitignore with %s: a tracked file that changed is committed, a new hidden one is not, and only once',
    (rule) => {
      const a = agent()
      writeFileSync(join(a.dir, 'CLAUDE.md'), PLACEHOLDER)
      a.commit('new')
      put(a.dir, { 'CLAUDE.md': '# Rendered\n', 'memory/STATE.md': 'changed since\n', [LOCAL]: '{}\n' })
      ignoreEverywhere(a.home, `${rule}\nsettings.local.json`)
      expect(a.commit('already', { GIT_CONFIG_GLOBAL: signingConfig(a.home) })).toContain('DID committed the rendered')
      expect(a.git('show', 'HEAD:CLAUDE.md')).toBe('# Rendered')
      expect(a.git('show', 'HEAD:memory/STATE.md')).toBe('changed since')
      expect(a.committed()).not.toContain(LOCAL)
      expect(a.commit('already')).toContain('already done')
    },
  )

  it('a commit git refuses is said, with how to make it, the first one and a later one', () => {
    const a = agent()
    const hook = join(a.home, 'hooks', 'pre-commit')
    put(a.home, { 'hooks/pre-commit': '#!/bin/sh\necho "hook: refused" >&2\nexit 1\n' })
    spawnSync('chmod', ['+x', hook])
    const refusing = { GIT_CONFIG_GLOBAL: join(a.home, 'refusing') }
    put(a.home, { refusing: `[core]\n hooksPath = ${dirname(hook)}\n` })
    const first = a.commit('new', refusing)
    for (const s of ['hook: refused', 'the first git commit failed', 'run ./install.sh again', 'NO_FIRST_COMMIT=1'])
      expect(first).toContain(s)
    writeFileSync(join(a.dir, 'CLAUDE.md'), PLACEHOLDER)
    a.commit('new')
    writeFileSync(join(a.dir, 'CLAUDE.md'), '# Rendered\n')
    expect(a.commit('already', refusing)).toContain('could not be committed')
  })

  it.each([false, true])(
    'a failed first commit, then the weekly snapshot (and a commit of the owner: %s): the next run commits the rest, unless the owner commits here',
    (ownersCommit) => {
      const a = agent()
      a.git('init', '-q')
      // the real snapshot: its message is what the step tells it by
      const lib = ['weekly-snapshot.sh', '_talos_py.sh', '_agent_root.py', '_talos_layout.py']
      mkdirSync(join(a.dir, 'scripts'))
      for (const f of lib) copyFileSync(join(REPO, 'kit', 'scripts', f), join(a.dir, 'scripts', f))
      const env = { PATH: process.env.PATH, HOME: a.home, GIT_CONFIG_GLOBAL: '/dev/null' }
      const snap = spawnSync('bash', [join(a.dir, 'scripts', 'weekly-snapshot.sh')], {
        encoding: 'utf8',
        cwd: a.dir,
        env,
      })
      expect(snap.stdout + snap.stderr).toContain('snapshot: committed')
      expect(a.committed()).not.toContain('CLAUDE.md')
      if (ownersCommit)
        a.git('-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', 'mine')
      const before = a.git('rev-parse', 'HEAD')
      a.commit('already')
      if (ownersCommit) expect(a.git('rev-parse', 'HEAD')).toBe(before)
      else
        expect(a.committed()).toEqual(expect.arrayContaining(['CLAUDE.md', '.claude/settings.json', 'memory/STATE.md']))
    },
  )
})

describe('root install.sh with the git settings of an owner', () => {
  const ARGS = ['--no-app', '--yes']
  it(
    'a hook that refuses the first commit is said and the install finishes; the rerun makes it, past signing and a gitignore that hides everything',
    () => {
      const sb = sandbox()
      const hooks = join(sb.root, 'hooks')
      mkdirSync(hooks)
      writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho "hook: refused" >&2\nexit 1\n', { mode: 0o755 })
      ignoreEverywhere(sb.home, '*')
      const env = { ...mac, GIT_CONFIG_GLOBAL: signingConfig(sb.home, `[core]\n hooksPath = ${hooks}\n`) }
      const r = run(sb, ARGS, env)
      expect(r.code, r.out.slice(-1500)).toBe(0)
      for (const f of ['.mcp.json', 'start-talos.sh']) expect(existsSync(join(sb.agent, f)), f).toBe(true)
      expect(r.stderr).toContain(`the first git commit failed in ${sb.agent}`)
      expect(r.stdout).toContain('all checks pass but the first git commit')
      expect(r.stdout.split('Set up: ')[1]?.split('\n')[0]).not.toContain('first git commit')
      rmSync(join(hooks, 'pre-commit'))
      const again = run(sb, ARGS, env)
      expect(again.code, again.out.slice(-1500)).toBe(0)
      expect(again.stdout).toContain('first git commit in')
      expect(gitIn(sb.agent, sb.home, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toContain('CLAUDE.md')
    },
    scaled(300_000),
  )

  it(
    'a failed first commit does not hide another problem verify-install finds in a fresh install',
    () => {
      const sb = sandbox()
      const hooks = join(sb.root, 'hooks')
      mkdirSync(hooks)
      // the hook also breaks the new folder, before the installer checks it
      writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho "{}" > .claude/settings.json\nexit 1\n', {
        mode: 0o755,
      })
      const cfg = join(sb.home, '.gitconfig')
      writeFileSync(cfg, `[core]\n hooksPath = ${hooks}\n`)
      const r = run(sb, ARGS, { ...mac, GIT_CONFIG_GLOBAL: cfg })
      expect(r.code, r.out.slice(-1500)).toBe(1)
      expect(r.stderr).toContain('verify-install.sh reports problems')
    },
    scaled(300_000),
  )
})
