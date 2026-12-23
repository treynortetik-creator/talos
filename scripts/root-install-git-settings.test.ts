// The owner's own git settings and the installer's commits in the agent folder (#2206): a global gitignore, commit signing or a
// failing hook never stops the install, and no file those settings kept out of an existing folder is committed.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { mac, REPO, run, type Sandbox, sandbox } from './root-install-harness.ts'

const ARGS = ['--no-app', '--yes']
const git = (sb: Sandbox, ...args: string[]) =>
  spawnSync('git', ['-C', sb.agent, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null' },
  }).stdout.trim()
const committed = (sb: Sandbox) => git(sb, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')
const finished = (sb: Sandbox) => ({
  mcp: existsSync(join(sb.agent, '.mcp.json')),
  launch: existsSync(join(sb.agent, 'start-talos.sh')),
})
const globalIgnore = (sb: Sandbox, lines: string) => {
  mkdirSync(join(sb.home, '.config', 'git'), { recursive: true })
  writeFileSync(join(sb.home, '.config', 'git', 'ignore'), lines)
}
/** A ~/.gitconfig whose signer needs a person (a pinentry or a key touch) and has none: it fails, as gpg does without a terminal. */
const signingConfig = (sb: Sandbox) => {
  const cfg = join(sb.home, '.gitconfig')
  const signer = join(sb.root, 'signer')
  writeFileSync(signer, '#!/bin/sh\necho "gpg: signing failed: Inappropriate ioctl for device" >&2\nexit 2\n', {
    mode: 0o755,
  })
  writeFileSync(
    cfg,
    `[user]\n name = Alex\n email = alex@example.com\n[commit]\n gpgsign = true\n[gpg]\n program = ${signer}\n`,
  )
  return cfg
}

it(
  'control: a fresh install with no git settings finishes',
  () => {
    const sb = sandbox()
    const r = run(sb, ARGS, mac)
    expect(r.code, r.out.slice(-1500)).toBe(0)
    expect(committed(sb)).toEqual(expect.arrayContaining(['CLAUDE.md', '.claude/settings.json']))
  },
  scaled(300_000),
)

for (const line of ['.claude/', 'CLAUDE.md', 'memory/', '*.md', '*'])
  it(
    `a global gitignore with ${line} does not stop the install, and the first commit holds the kit's files`,
    () => {
      const sb = sandbox()
      globalIgnore(sb, `${line}\n`)
      const r = run(sb, ARGS, mac)
      expect({ code: r.code, ...finished(sb) }, r.out.slice(-1500)).toEqual({ code: 0, mcp: true, launch: true })
      expect(committed(sb)).toEqual(expect.arrayContaining(['CLAUDE.md', '.claude/settings.json', 'memory/STATE.md']))
      expect(r.stdout).not.toContain('left out of that commit')
      const again = run(sb, ARGS, mac)
      expect(again.code, again.out.slice(-1500)).toBe(0)
      expect(git(sb, 'rev-list', '--count', 'HEAD')).toBe('1')
      expect(readFileSync(join(sb.home, '.config', 'git', 'ignore'), 'utf8')).toBe(`${line}\n`)
    },
    scaled(300_000),
  )

it(
  'commit signing that cannot run here does not stop the install, and the git config stays as it was',
  () => {
    const sb = sandbox()
    const cfg = signingConfig(sb)
    const before = readFileSync(cfg, 'utf8')
    const r = run(sb, ARGS, { ...mac, GIT_CONFIG_GLOBAL: cfg })
    expect({ code: r.code, ...finished(sb) }, r.out.slice(-1500)).toEqual({ code: 0, mcp: true, launch: true })
    expect(git(sb, 'log', '-1', '--format=%s by %an')).toBe('day zero by Alex')
    expect(readFileSync(cfg, 'utf8')).toBe(before)
    expect(git(sb, 'config', '--local', '--get-regexp', 'gpg|sign|exclude|user')).toBe('')
  },
  scaled(300_000),
)

it(
  'an agent that already existed without a repository: what the global gitignore hides stays out of the commit',
  () => {
    const sb = sandbox()
    expect(run(sb, ARGS, mac).code).toBe(0)
    rmSync(join(sb.agent, '.git'), { recursive: true, force: true })
    writeFileSync(join(sb.agent, '.claude', 'settings.local.json'), '{"env":{"A":"fictional"}}\n')
    writeFileSync(join(sb.agent, 'memory', 'diary.private.md'), 'fictional\n')
    globalIgnore(sb, '**/.claude/settings.local.json\n*.private.md\nCLAUDE.md\n')
    const r = run(sb, ARGS, mac)
    expect(r.code, r.out.slice(-1500)).toBe(0)
    const files = committed(sb)
    expect(files).toEqual(expect.arrayContaining(['CLAUDE.md', '.claude/settings.json', 'memory/STATE.md']))
    expect(files).not.toContain('.claude/settings.local.json')
    expect(files).not.toContain('memory/diary.private.md')
  },
  scaled(300_000),
)

it(
  'an agent that already existed: a whole folder the global gitignore hides is left out, and its own .gitignore counts',
  () => {
    const sb = sandbox()
    expect(run(sb, ARGS, mac).code).toBe(0)
    rmSync(join(sb.agent, '.git'), { recursive: true, force: true })
    writeFileSync(join(sb.agent, '.gitignore'), `${readFileSync(join(sb.agent, '.gitignore'), 'utf8')}\nCLAUDE.md\n`)
    globalIgnore(sb, '.claude/\n')
    const r = run(sb, ARGS, mac)
    expect(r.code, r.out.slice(-1500)).toBe(0)
    const files = committed(sb)
    expect(files).toContain('memory/STATE.md')
    expect(files.filter((f) => f.startsWith('.claude/') || f === 'CLAUDE.md')).toEqual([])
    expect(r.stdout).toContain('left out of that commit: what your global gitignore hides in .claude\n')
  },
  scaled(300_000),
)

it(
  'a first commit that still fails (a global hook that refuses) is said, the install finishes, and a rerun makes it',
  () => {
    const sb = sandbox()
    const hooks = join(sb.root, 'hooks')
    mkdirSync(hooks)
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho "hook: refused" >&2\nexit 1\n', { mode: 0o755 })
    const cfg = join(sb.home, '.gitconfig')
    writeFileSync(cfg, `[core]\n hooksPath = ${hooks}\n`)
    const env = { ...mac, GIT_CONFIG_GLOBAL: cfg }
    const r = run(sb, ARGS, env)
    expect({ code: r.code, ...finished(sb) }, r.out.slice(-1500)).toEqual({ code: 0, mcp: true, launch: true })
    expect(r.stderr).toContain('hook: refused')
    expect(r.stderr).toContain(`the first git commit failed in ${sb.agent}`)
    expect(r.stdout).toContain('all checks pass but the first git commit')
    expect(r.stdout).toContain('was not made')
    expect(r.out).not.toContain('all checks pass\n')
    expect(r.stdout.split('Set up: ')[1]?.split('\n')[0]).not.toContain('first git commit')
    // a rerun that fails too still finishes; one with the hook mended makes the commit
    expect(run(sb, ARGS, env).code).toBe(0)
    rmSync(join(hooks, 'pre-commit'))
    const again = run(sb, ARGS, env)
    expect(again.code, again.out.slice(-1500)).toBe(0)
    expect(again.stdout).toContain('first git commit in')
    expect(committed(sb)).toContain('CLAUDE.md')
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
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho "{}" > .claude/settings.json\nexit 1\n', { mode: 0o755 })
    const cfg = join(sb.home, '.gitconfig')
    writeFileSync(cfg, `[core]\n hooksPath = ${hooks}\n`)
    const r = run(sb, ARGS, { ...mac, GIT_CONFIG_GLOBAL: cfg })
    expect(r.code, r.out.slice(-1500)).toBe(1)
    expect(r.stderr).toContain('verify-install.sh reports problems')
  },
  scaled(300_000),
)

for (const broken of [false, true])
  it(
    `the commit of a CLAUDE.md rendered late ${broken ? 'that fails is said and the install finishes' : 'is not stopped by signing or a global gitignore'}`,
    () => {
      const sb = sandbox()
      expect(run(sb, ARGS, mac).code).toBe(0)
      // as an install that stopped before the render left it: the day-zero commit holds the placeholder
      const placeholder = readFileSync(join(REPO, 'kit', 'CLAUDE.md'))
      writeFileSync(join(sb.agent, 'CLAUDE.md'), placeholder)
      rmSync(join(sb.agent, '.git'), { recursive: true, force: true })
      git(sb, 'init', '-q')
      git(sb, 'add', 'CLAUDE.md', '.claude')
      git(sb, '-c', 'user.name=Talos', '-c', 'user.email=talos@example.com', 'commit', '-qm', 'day zero')
      globalIgnore(sb, '.claude/\nCLAUDE.md\n')
      if (broken) writeFileSync(join(sb.root, 'fail-commit'), '')
      const r = run(sb, ARGS, { ...mac, GIT_CONFIG_GLOBAL: signingConfig(sb) })
      expect(r.code, r.out.slice(-1500)).toBe(0)
      if (broken) expect(r.stderr).toContain('could not be committed')
      else {
        expect(git(sb, 'log', '-1', '--format=%s')).toContain('the default CLAUDE.md')
        expect(git(sb, 'show', 'HEAD:CLAUDE.md')).not.toBe(placeholder.toString().trim())
      }
    },
    scaled(300_000),
  )

// An install that stopped before the render left a folder that is not new: whatever was put there since is the owner's. What its
// day-zero commit already holds stays tracked; with no commit yet, all of a hidden folder is left out.
const LOCAL = '.claude/settings.local.json'
const DIARY = 'memory/diary.private.md'
for (const [rule, hasCommit, leftOut] of [
  [`**/${LOCAL}`, true, [LOCAL]],
  ['.claude/*', true, [LOCAL]],
  ['memory', true, [DIARY, 'memory/STATE.md']],
  ['*', true, [LOCAL, DIARY, 'memory/STATE.md']],
  ['settings.local.json\n*.private.md', false, [LOCAL, DIARY]],
  ['.claude/', false, [LOCAL, '.claude/settings.json']],
  ['*', false, [LOCAL, '.claude/settings.json', DIARY, 'memory/STATE.md']],
] as [string, boolean, string[]][])
  it(
    `an install that stopped part-way ${hasCommit ? 'after' : 'without'} its first commit, finished under a global gitignore with ${JSON.stringify(rule)}: what it hides stays out and is said`,
    () => {
      const sb = sandbox()
      writeFileSync(join(sb.root, 'fail-render'), '')
      expect(run(sb, ARGS, mac).code).toBe(1)
      rmSync(join(sb.root, 'fail-render'))
      if (!hasCommit) rmSync(join(sb.agent, '.git'), { recursive: true, force: true })
      writeFileSync(join(sb.agent, LOCAL), '{"env":{"A":"fictional"}}\n')
      writeFileSync(join(sb.agent, DIARY), 'fictional\n')
      globalIgnore(sb, `${rule}\n`)
      const r = run(sb, ARGS, mac)
      expect({ code: r.code, ...finished(sb) }, r.out.slice(-1500)).toEqual({ code: 0, mcp: true, launch: true })
      const files = committed(sb)
      const all = ['CLAUDE.md', LOCAL, '.claude/settings.json', DIARY, 'memory/STATE.md']
      expect(all.filter((f) => !files.includes(f))).toEqual(leftOut)
      expect(r.stdout).toContain('left out of that commit: what your global gitignore hides in ')
    },
    scaled(300_000),
  )

for (const line of ['.claude/', 'memory/', '*'])
  it(
    `a finished agent whose day-zero commit holds the placeholder and tracked folders, under a global gitignore with ${line}: the rendered CLAUDE.md is committed`,
    () => {
      const sb = sandbox()
      expect(run(sb, ARGS, mac).code).toBe(0)
      const rendered = readFileSync(join(sb.agent, 'CLAUDE.md'), 'utf8')
      writeFileSync(join(sb.agent, 'CLAUDE.md'), readFileSync(join(REPO, 'kit', 'CLAUDE.md')))
      rmSync(join(sb.agent, '.git'), { recursive: true, force: true })
      git(sb, 'init', '-q')
      git(sb, 'add', 'CLAUDE.md', '.claude', 'memory')
      git(sb, '-c', 'user.name=Talos', '-c', 'user.email=talos@example.com', 'commit', '-qm', 'day zero')
      writeFileSync(join(sb.agent, 'CLAUDE.md'), rendered)
      // a tracked file that changed is committed; a new one the owner hides is not
      writeFileSync(join(sb.agent, 'memory', 'STATE.md'), 'changed since\n')
      writeFileSync(join(sb.agent, '.claude', 'settings.local.json'), '{}\n')
      globalIgnore(sb, `${line}\nsettings.local.json\n`)
      const r = run(sb, ARGS, mac)
      expect(r.code, r.out.slice(-1500)).toBe(0)
      expect(r.out).not.toContain('could not be committed')
      expect(git(sb, 'log', '-1', '--format=%s')).toContain('the default CLAUDE.md')
      expect(git(sb, 'show', 'HEAD:CLAUDE.md')).toBe(rendered.trim())
      expect(git(sb, 'show', 'HEAD:memory/STATE.md')).toBe('changed since')
      expect(committed(sb)).not.toContain('.claude/settings.local.json')
      expect(run(sb, ARGS, mac).stdout).not.toContain('committed the rendered')
    },
    scaled(300_000),
  )

for (const ownersCommit of [false, true])
  it(
    `a failed first commit, then the weekly snapshot${ownersCommit ? ' and a commit of the owner: the rerun leaves the repository to them' : ': the rerun still commits CLAUDE.md and .claude, once'}`,
    () => {
      const sb = sandbox()
      writeFileSync(join(sb.root, 'fail-commit'), '')
      expect(run(sb, ARGS, mac).code).toBe(0)
      rmSync(join(sb.root, 'fail-commit'))
      const snapshot = spawnSync('bash', [join(sb.agent, 'scripts', 'weekly-snapshot.sh')], {
        encoding: 'utf8',
        cwd: sb.agent,
        env: { PATH: process.env.PATH, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null' },
      })
      expect(snapshot.stdout + snapshot.stderr).toContain('snapshot: committed')
      // the first run staged these too; the snapshot commits only the notes
      expect(committed(sb)).not.toContain('CLAUDE.md')
      if (ownersCommit) {
        git(sb, 'reset', '-q')
        git(sb, '-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '-q', '--allow-empty', '-m', 'mine')
      }
      const before = git(sb, 'rev-parse', 'HEAD')
      const r = run(sb, ARGS, mac)
      expect(r.code, r.out.slice(-1500)).toBe(0)
      if (ownersCommit) expect(git(sb, 'rev-parse', 'HEAD')).toBe(before)
      else {
        expect(committed(sb)).toEqual(expect.arrayContaining(['CLAUDE.md', '.claude/settings.json', 'memory/STATE.md']))
        const head = git(sb, 'rev-parse', 'HEAD')
        expect(run(sb, ARGS, mac).code).toBe(0)
        expect(git(sb, 'rev-parse', 'HEAD')).toBe(head)
      }
    },
    scaled(300_000),
  )
