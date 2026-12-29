// The owner's own git settings and the installer's commits in the agent folder (#2206): a global gitignore, commit signing or a
// failing hook never stops the install, and no file those settings kept out of an existing folder is committed. The commits are made
// by scripts/install-first-commit.sh, asked directly on a small agent folder; two whole installs show how a run ends without one.
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { piece, REPO } from './root-install-harness.ts'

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
  // A folder from before this run: whatever was put there since is the owner's, and the global gitignore may be what keeps a private file
  // out. What its day-zero commit already holds stays tracked; with no commit yet, all of a hidden folder is left out.
  it.each<[string, 'commit' | 'no commit', string[]]>([
    ['*', 'commit', [LOCAL, DIARY, 'memory/STATE.md']],
    ['settings.local.json\n*.private.md\nCLAUDE.md', 'no commit', [LOCAL, DIARY]],
  ])('a folder that was there (%j, %s): what the global gitignore hides stays out,', (rule, had, leftOut) => {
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
    a.commit(had === 'commit' ? 'unfinished' : 'already')
    const files = a.committed()
    const all = ['CLAUDE.md', LOCAL, '.claude/settings.json', DIARY, 'memory/STATE.md']
    expect(all.filter((f) => !files.includes(f))).toEqual(leftOut)
    expect(a.git('show', 'HEAD:CLAUDE.md')).toBe('# My agent')
  })

  it("the folder's own .gitignore counts, CLAUDE.md included", () => {
    const a = agent()
    appendFileSync(join(a.dir, '.gitignore'), 'CLAUDE.md\n')
    a.commit('already')
    expect(a.committed()).toEqual(['.claude/settings.json', 'memory/STATE.md', 'wiki/_index.md'])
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
