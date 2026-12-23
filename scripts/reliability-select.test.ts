// gate-reads: docs/RELIABILITY.md CODING_STANDARDS.md
// The reliability selector (scripts/reliability-select.ts): which catalog rows a patch selects, from real `git diff` output of
// each kind of change (rename, deletion, quoted path, binary, mode-only, -U0 and -U3), plus the CLI's exit codes. Written red first.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { main } from './reliability-select.ts'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const STANDARDS = `# Standards

### 1. Races

- **Rule:** assume a second process at any time.
- **Test:** run it twice.

### 2. Time assumptions

- **Rule:** clocks jump.

### 3. Unhappy UI states

- **Rule:** any screen change works at phone width.

### 4. Wrong identity

- **Rule:** trust proven identity only. Approvals bind
  what was shown.
- **Test:** a second caller is refused.

### Trust

- **Rule:** recompute the digest.

### Environment

- **Rule:** do not inherit the party's PATH.
`
const head = '| id | class | trigger | check | incident |\n|---|---|---|---|---|\n'
const CATALOG = `${head}${[
  '| R-1 | Races | `/sqlite/i` | Interleave two writers. | commit abcdef1 |',
  '| R-2 | Time assumptions | `/setTimeout/i` | Cross a clock jump. | commit abcdef1 |',
  '| R-3 | Unhappy UI states | `**/*.tsx` | Try phone width. | commit abcdef1 |',
  '| R-4 | Wrong identity | `secret/**` + `/token/i` | A second caller. | commit abcdef1 |',
  '| R-5 | Trust | `docs/**` | Recompute it \\| really. | commit abcdef1 |',
  '| R-6 | Environment | `/launcher/i` OR `bin/**` | Start it clean. | commit abcdef1 |',
  '| R-7 | Races | `/replay/i` | Replay once. | commit abcdef1 |',
].join('\n')}\n`

// ---- real git diffs of each kind
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
}
function git(cwd: string, ...a: string[]): string {
  const r = spawnSync('git', a, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 26 })
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
  return r.stdout
}
/** A repository with `files` committed; `change` edits the tree; returns the diff of that change with the given flags. */
function diffOf(files: Record<string, string | Buffer>, change: (dir: string) => void, ...flags: string[]): string {
  const d = mkdtempSync(join(tmpdir(), 'relsel-'))
  dirs.push(d)
  git(d, 'init', '-q', '-b', 'main')
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(d, f)), { recursive: true })
    writeFileSync(join(d, f), c)
  }
  git(d, 'add', '-A')
  git(d, 'commit', '-qm', 'base')
  change(d)
  git(d, 'add', '-A')
  return git(d, 'diff', '--cached', '--no-color', '-M', ...flags)
}

describe('the command line', () => {
  const T = mkdtempSync(join(tmpdir(), 'relsel-cli-'))
  dirs.push(T)
  const cat = join(T, 'catalog.md')
  const std = join(T, 'standards.md')
  writeFileSync(cat, CATALOG)
  writeFileSync(std, STANDARDS)
  const run = (args: string[], input = '') => {
    const out: string[] = []
    const err: string[] = []
    const code = main(['--catalog', cat, '--standards', std, ...args], {
      stdin: () => input,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }

  it('a patch on stdin: rows exit 0; a clean zero exits 0 and says so', () => {
    const p = diffOf({ 'a.ts': 'x\n' }, (d) => writeFileSync(join(d, 'a.ts'), 'x\nsqlite\n'))
    const hit = run([], p)
    expect(hit.code).toBe(0)
    expect(hit.out).toContain('| R-1 | Races |')
    const zero = run(
      [],
      diffOf({ 'a.ts': 'x\n' }, (d) => writeFileSync(join(d, 'a.ts'), 'y\n')),
    )
    expect(zero.code).toBe(0)
    expect(zero.out).toMatch(/no rows matched/)
  })
})
