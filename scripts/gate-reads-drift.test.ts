// gate-reads: *.test.ts *.test.tsx
// A test that walks other files of the repo (every source, test or doc in a folder) is planned for a change to one of them only by
// a `// gate-reads: <patterns>` line (scripts/gate.sh, GUARDS): such a test imports none of what it reads, so nothing else finds
// it. Two repo-wide guards went red on main for want of the line (test-bridge-spawn, test-timeouts: a test-only change passed its
// push gate, which ran only the affected tests). This lists the tests that look like such a walker and holds each to the line.
//
// "Walker" is kept simple on purpose: one line of the test (1) lists a folder recursively, by a helper named walk / tsFiles /
// testFiles / sourceFiles / allFiles, by readdirSync with `recursive: true`, by a Glob, or by `git ls-files`, and (2) names a path that climbs
// out of the test's own folder from where the file sits (import.meta, __dirname, then `..`), or one built from such a path
// (`const SRC = join(import.meta.dir, '..', 'src')`, then `tsFiles(SRC)`). A test that walks only a folder it made in a temp
// dir, or its own fixtures, has no such path and is not caught. It misses a walker handed its folder through a function
// argument, and a walk in another helper file: this is a net for the common shape, not a proof. A walker that reads a folder no
// repo change reaches is listed in OWN_FOLDERS below, with the folder.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const TEST_ROOTS = ['packages', 'apps/relay', 'apps/web', 'apps/mobile', 'scripts', 'apps/bridge/test']

function testFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...testFiles(p))
    else if (/\.test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

const LISTS_TREE =
  /\b(walk|tsFiles|testFiles|sourceFiles|allFiles|swiftFiles)\(|\b(readdirSync|readdir|globSync)\(|\bGlob\(|['"]ls-files['"][^\n]*cwd:\s*\w+/
const ANCHOR = /import\.meta\.(dir|dirname|url)|__dirname/
const ROOT_NAMES = ['ROOT', 'REPO', 'REPO_ROOT', 'repoRoot']
const HAS_LINE = /^\/\/ gate-reads: \S/m
const uses = (name: string, text: string) => new RegExp(`\\b${name}\\b`).test(text)

/** The names a test gives to a path that starts where the test file sits and climbs out of its folder (`..`), and to the paths
 * built from those: the repo root, a source folder. Three ways in: the path is built from import.meta / __dirname with `..`;
 * from a name that was (`here = fileURLToPath(new URL('.', import.meta.url))`, then `join(here, '../../..')`); or the name is
 * ROOT / REPO / repoRoot, imported (`import { ROOT } from './size-report.ts'`) or defined by the test. A fixture folder under
 * the test's own folder has no `..` and is not one. */
function repoPaths(text: string): string[] {
  const repo = new Set<string>()
  const here = new Set<string>() // anchored, not yet climbing out
  for (const m of text.matchAll(/^import\s*\{([^}]*)\}\s*from\s*'\.[^']*'/gm))
    for (const n of (m[1] ?? '').split(',')) {
      const name =
        n
          .trim()
          .split(/\s+as\s+/)
          .pop() ?? ''
      if (ROOT_NAMES.includes(name)) repo.add(name)
    }
  const defs = [...text.matchAll(/^\s*(?:export )?(?:const|let)\s+(\w+)\s*(?::[^=\n]+)?=\s*([^\n]*)$/gm)]
  for (let grew = true; grew; ) {
    grew = false
    for (const [, name, rhs] of defs) {
      if (!name || !rhs || !/^(join|resolve|dirname|path\.\w+|fileURLToPath|realpathSync|new URL|`)/.test(rhs.trim()))
        continue // a path, not a result computed from one
      const climbs = /\.\./.test(rhs)
      const fromAnchor = ANCHOR.test(rhs) || [...here].some((n) => uses(n, rhs))
      if (!repo.has(name) && ((fromAnchor && climbs) || [...repo].some((n) => uses(n, rhs)))) {
        repo.add(name)
        grew = true
      } else if (!here.has(name) && !repo.has(name) && ANCHOR.test(rhs)) {
        here.add(name)
        grew = true
      }
    }
  }
  return [...repo]
}

/** The names of the test's own helpers that list a folder: `function files(dir) {` or `const files = (dir) =>` with a readdirSync
 * in the next lines. A call to one with a repo path is a walk like any other. */
function ownWalkers(text: string): string[] {
  const lines = text.split('\n')
  const out: string[] = []
  lines.forEach((l, i) => {
    const m = l.match(
      /^\s*(?:export )?(?:async )?(?:function\s+(\w+)|(?:const|let)\s+(\w+)\s*(?::[^=\n]+)?=\s*(?:async\s*)?\()/,
    )
    const name = m?.[1] ?? m?.[2]
    if (name && lines.slice(i, i + 8).some((x) => /\breaddirSync\(/.test(x))) out.push(name)
  })
  return out
}

/** True when the text walks a tree from a path above its own folder (see the header). */
function walksRepo(text: string): boolean {
  const names = repoPaths(text)
  const own = ownWalkers(text).map((n) => new RegExp(`\\b${n}\\(`))
  return text.split('\n').some((l) => {
    if (!(LISTS_TREE.test(l) || own.some((r) => r.test(l))) || /^\s*(\/\/|\*)/.test(l)) return false
    return (ANCHOR.test(l) && /\.\./.test(l)) || names.some((n) => uses(n, l))
  })
}

/** Walkers that read a folder no repo change reaches (their own temp folder, a build output, node_modules): no line is owed. */
const OWN_FOLDERS: Record<string, string> = {
  'packages/protocol/test/redact-base64-false-cuts.test.ts':
    'node_modules (installed packages, not a file a change edits)',
}

describe('every test that walks repo files says so with a gate-reads line', () => {
  it('walksRepo: a tree walk from the test file or the repo root counts; a plain read, or a walk of a temp folder, does not', () => {
    expect(walksRepo("const ROOT = join(import.meta.dirname, '..')\nconst fs = tsFiles(join(ROOT, 'src'))")).toBe(true)
    expect(walksRepo("const SRC = join(import.meta.dir, '..', 'src')\nconst ROOT2 = join(SRC, 'x')\nwalk(ROOT2)")).toBe(
      true,
    )
    expect(walksRepo("const FIX = join(import.meta.dir, 'fixtures')\nwalk(FIX)")).toBe(false)
    expect(
      walksRepo(
        "const H = join(import.meta.dir, '..')\nfor (const n of readdirSync(h)) cpSync(a, b, { recursive: true })",
      ),
    ).toBe(false)
    expect(walksRepo("readdirSync(join(import.meta.dirname, '..'), { recursive: true })")).toBe(true)
    expect(
      walksRepo("const root = join(import.meta.dirname, '..')\nspawnSync('git', ['ls-files', '-z'], { cwd: root })"),
    ).toBe(true)
    expect(
      walksRepo("spawnSync('git', ['ls-files'], { cwd: repo })  // a scratch repo\nconst here = import.meta.dirname"),
    ).toBe(false)
    expect(walksRepo("const text = readFileSync(join(import.meta.dir, '..', 'src', 'a.ts'), 'utf8')")).toBe(false)
    expect(walksRepo("const dir = mkdtempSync(join(tmpdir(), 'x-'))\nconst all = walk(dir)")).toBe(false)
  })

  it('no test that walks repo files lacks the line', () => {
    const missing = TEST_ROOTS.flatMap((d) => testFiles(join(ROOT, d)))
      .filter((f) => {
        const text = readFileSync(f, 'utf8')
        return walksRepo(text) && !HAS_LINE.test(text) && !(relative(ROOT, f) in OWN_FOLDERS)
      })
      .map((f) => relative(ROOT, f))
    expect(
      missing,
      'add `// gate-reads: <case patterns of the files it reads>` (scripts/gate.sh, GUARDS), or list it in OWN_FOLDERS with the folder',
    ).toEqual([])
  })

  it('every OWN_FOLDERS entry is still a test that walks and has no line (a stale entry hides a missing one)', () => {
    for (const f of Object.keys(OWN_FOLDERS)) {
      const text = readFileSync(join(ROOT, f), 'utf8')
      expect(walksRepo(text) && !HAS_LINE.test(text), f).toBe(true)
    }
  })

  it('with its line taken off, most of the tests that carry one are caught (the shapes: an imported ROOT, a two-step anchor)', () => {
    const marked = TEST_ROOTS.flatMap((d) => testFiles(join(ROOT, d))).filter((f) =>
      HAS_LINE.test(readFileSync(f, 'utf8')),
    )
    const stripped = (f: string) => readFileSync(f, 'utf8').replace(/^\/\/ gate-reads:.*\n/gm, '')
    const caught = marked.filter((f) => walksRepo(stripped(f)))
    console.log(`DRIFT caught ${caught.length} of ${marked.length}`)
    expect(caught.length).toBeGreaterThanOrEqual(55) // 62 when written; the rest read a named file, not a folder
    for (const f of ['scripts/test-timeouts.test.ts', 'packages/testkit/test/tmux-owned.test.ts'])
      expect(caught, f).toContain(join(ROOT, f))
  })
})
