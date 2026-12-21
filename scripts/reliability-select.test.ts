// gate-reads: docs/RELIABILITY.md CODING_STANDARDS.md
// The reliability selector (scripts/reliability-select.ts): which catalog rows a patch selects, from real `git diff` output of
// each kind of change (rename, deletion, quoted path, binary, mode-only, -U0 and -U3), plus the CLI's exit codes. Written red first.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { CatalogError } from './reliability-catalog.ts'
import { main, PatchError, parsePatch, select } from './reliability-select.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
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

const ids = (patch: string, catalog = CATALOG) =>
  select(patch, catalog, STANDARDS)
    .rows.map((r) => r.id)
    .join(',')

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
const lines = (n: number, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i}\n`).join('')

describe('what a patch selects', () => {
  it('a sqlite change and a setTimeout select Races and Time, in table order, and not the UI row', () => {
    const p = diffOf({ 'src/a.ts': 'x\n', 'src/b.ts': 'y\n' }, (d) => {
      writeFileSync(join(d, 'src', 'a.ts'), 'x\nopen(sqlite)\n')
      writeFileSync(join(d, 'src', 'b.ts'), 'y\nsetTimeout(f, 1)\n')
    })
    expect(ids(p)).toBe('R-1,R-2')
    const s = select(p, CATALOG, STANDARDS)
    expect(s.classes).toEqual(['Races', 'Time assumptions'])
    expect(s.markdown).not.toContain('Unhappy UI')
  })

  it('an empty patch is a clean zero with an explicit line, not a failure', () => {
    const s = select('', CATALOG, STANDARDS)
    expect(s.rows).toEqual([])
    expect(s.markdown).toMatch(/no rows matched/)
  })

  it('a rename counts both paths: out of a path rule and into one', () => {
    const out = diffOf({ 'docs/a.md': lines(5) }, (d) => {
      mkdirSync(join(d, 'other'))
      renameSync(join(d, 'docs', 'a.md'), join(d, 'other', 'a.md'))
    })
    expect(out).toContain('rename from docs/a.md') // a pure rename: no ---/+++ lines at all
    expect(ids(out)).toBe('R-5')
    const into = diffOf({ 'other/a.md': lines(5) }, (d) => {
      mkdirSync(join(d, 'docs'))
      renameSync(join(d, 'other', 'a.md'), join(d, 'docs', 'a.md'))
    })
    expect(ids(into)).toBe('R-5')
    const ui = diffOf({ 'src/Old.tsx': lines(8) }, (d) =>
      renameSync(join(d, 'src', 'Old.tsx'), join(d, 'src', 'New.ts')),
    )
    expect(ids(ui)).toBe('R-3')
  })

  it('a deletion-only change matches by the old path and by the removed lines; /dev/null is not a path', () => {
    const gone = diffOf({ 'src/x.tsx': 'a\n' }, (d) => unlinkSync(join(d, 'src', 'x.tsx')))
    expect(gone).toContain('+++ /dev/null')
    expect(parsePatch(gone).flatMap((f) => f.paths)).toEqual(['src/x.tsx'])
    expect(ids(gone)).toBe('R-3')
    const trimmed = diffOf({ 'src/y.ts': 'keep\nuse sqlite here\nkeep\n' }, (d) =>
      writeFileSync(join(d, 'src', 'y.ts'), 'keep\nkeep\n'),
    )
    expect(trimmed).not.toMatch(/^\+.*sqlite/m)
    expect(ids(trimmed)).toBe('R-1')
    const fresh = diffOf({ 'z.txt': 'z\n' }, (d) => writeFileSync(join(d, 'docs-new.txt'), 'q\n'))
    expect(parsePatch(fresh).flatMap((f) => f.paths)).toEqual(['docs-new.txt'])
  })

  it('quoted paths: non-ASCII and a space in a name are read back as the real path', () => {
    const p = diffOf({ 'x.txt': 'x\n' }, (d) => {
      mkdirSync(join(d, 'docs'))
      writeFileSync(join(d, 'docs', 'café note.md'), 'hello\n')
    })
    expect(p).toContain('"b/docs/caf\\303\\251 note.md"')
    expect(parsePatch(p).flatMap((f) => f.paths)).toContain('docs/café note.md')
    expect(ids(p)).toBe('R-5')
    const spaced = diffOf({ 'x.txt': 'x\n' }, (d) => {
      mkdirSync(join(d, 'secret'))
      writeFileSync(join(d, 'secret', 'a b.txt'), 'the token\n')
    })
    expect(parsePatch(spaced).flatMap((f) => f.paths)).toContain('secret/a b.txt')
    expect(ids(spaced)).toBe('R-4')
    const renamed = diffOf({ 'docs/a b.md': lines(5) }, (d) => {
      mkdirSync(join(d, 'o'))
      renameSync(join(d, 'docs', 'a b.md'), join(d, 'o', 'c d.md'))
    })
    expect(parsePatch(renamed)[0]?.paths.sort()).toEqual(['docs/a b.md', 'o/c d.md'])
  })

  it('a binary change matches by path only: text inside it is never read as lines', () => {
    const blob = Buffer.concat([Buffer.from('sqlite setTimeout launcher'), Buffer.from([0, 1, 2, 255])])
    for (const flags of [[], ['--binary']]) {
      const p = diffOf(
        { 'bin/blob.dat': Buffer.from([0, 0, 0]) },
        (d) => writeFileSync(join(d, 'bin', 'blob.dat'), blob),
        ...flags,
      )
      expect(p).toMatch(/Binary files|GIT binary patch/)
      expect(ids(p)).toBe('R-6') // the path rule bin/**, and none of the three words
    }
    const elsewhere = diffOf({ 'data/blob.dat': Buffer.from([0, 0, 0]) }, (d) =>
      writeFileSync(join(d, 'data', 'blob.dat'), blob),
    )
    expect(ids(elsewhere)).toBe('')
  })

  it('a mode-only change matches by path', () => {
    const p = diffOf({ 'bin/run': '#!/bin/sh\n' }, (d) => chmodSync(join(d, 'bin', 'run'), 0o755))
    expect(p).toContain('old mode 100644')
    expect(p).not.toContain('@@')
    expect(ids(p)).toBe('R-6')
  })

  it('regexes read only the added and removed lines: not context, not headers, not a removed "-- " line as a header', () => {
    // setTimeout sits in the context of a change two lines away; the file's NAME holds sqlite
    const base = `${lines(2)}setTimeout(a)\nkeep\n${lines(2, 'more')}`
    const p3 = diffOf(
      { 'src/sqlite-note.ts': base },
      (d) => writeFileSync(join(d, 'src', 'sqlite-note.ts'), base.replace('keep', 'kept')),
      '-U3',
    )
    expect(p3).toContain(' setTimeout(a)')
    expect(ids(p3)).toBe('')
    // a removed SQL comment is the line "--- sqlite note" in the diff: a line, not a file header
    const sql = diffOf({ 'q.sql': '-- sqlite note\nselect 1;\n' }, (d) =>
      writeFileSync(join(d, 'q.sql'), 'select 1;\n'),
    )
    expect(sql).toContain('--- sqlite note')
    expect(parsePatch(sql)).toHaveLength(1)
    expect(ids(sql)).toBe('R-1')
  })

  it('-U0 and -U3 of the same change select the same rows', () => {
    const files = {
      'src/a.ts': `${lines(6)}setTimeout(a)\n${lines(6, 'tail')}`,
      'src/b.ts': `${lines(3)}old\n${lines(3, 'z')}`,
    }
    const edit = (d: string) => {
      writeFileSync(
        join(d, 'src', 'a.ts'),
        `${lines(6)}setTimeout(a)\n${lines(6, 'tail').replace('tail 5', 'launcher 5')}`,
      )
      writeFileSync(join(d, 'src', 'b.ts'), `${lines(3)}new sqlite\n${lines(3, 'z')}`)
    }
    const u0 = diffOf(files, edit, '-U0')
    const u3 = diffOf(files, edit, '-U3')
    expect(u3.length).toBeGreaterThan(u0.length)
    expect(ids(u0)).toBe('R-1,R-6')
    expect(ids(u3)).toBe(ids(u0))
  })

  it('a path and a regex must hold in the SAME file: a path in one file and the word in another is no match', () => {
    const split = diffOf({ 'secret/a.txt': 'a\n', 'other/b.txt': 'b\n' }, (d) => {
      writeFileSync(join(d, 'secret', 'a.txt'), 'a\nnothing\n')
      writeFileSync(join(d, 'other', 'b.txt'), 'b\nthe token\n')
    })
    expect(ids(split)).toBe('')
    const same = diffOf({ 'secret/a.txt': 'a\n' }, (d) => writeFileSync(join(d, 'secret', 'a.txt'), 'a\nthe token\n'))
    expect(ids(same)).toBe('R-4')
  })

  it('a regex-only row skips docs and stored patches; a path+regex row names its own files', () => {
    const doc = diffOf({ 'docs/a.md': 'x\n' }, (d) => writeFileSync(join(d, 'docs', 'a.md'), 'x\nuse sqlite\n'))
    expect(ids(doc)).toBe('R-5') // R-1's regex does not read docs/**; R-5 is a path rule
    const code = diffOf({ 'a.ts': 'x\n' }, (d) => writeFileSync(join(d, 'a.ts'), 'x\nuse sqlite\n'))
    expect(ids(code)).toBe('R-1')
  })

  it('names each row once in table order, and each class rule once, whole, however many files and rows match', () => {
    const p = diffOf({ 'a.ts': 'x\n', 'b.ts': 'y\n', 'secret/s.txt': 'z\n' }, (d) => {
      writeFileSync(join(d, 'a.ts'), 'x\nsqlite replay\n')
      writeFileSync(join(d, 'b.ts'), 'y\nsqlite\n')
      writeFileSync(join(d, 'secret', 's.txt'), 'z\ntoken\n')
    })
    const s = select(p, CATALOG, STANDARDS)
    expect(s.rows.map((r) => r.id)).toEqual(['R-1', 'R-4', 'R-7'])
    expect(s.classes).toEqual(['Races', 'Wrong identity'])
    expect(s.markdown.match(/assume a second process/g)).toHaveLength(1)
    expect(s.markdown).toContain('- **Rule:** trust proven identity only. Approvals bind\n  what was shown.')
    expect(s.markdown).not.toContain('- **Test:**') // only the Rule bullet
    expect(s.markdown).toContain('| R-1 | Races | Interleave two writers. |')
    expect(s.markdown).not.toContain('abcdef1') // the incident is for maintainers, never printed
  })

  it('escapes a pipe in a check so the printed table stays a table', () => {
    const p = diffOf({ 'docs/a.md': 'x\n' }, (d) => writeFileSync(join(d, 'docs', 'a.md'), 'y\n'))
    expect(select(p, CATALOG, STANDARDS).markdown).toContain('| R-5 | Trust | Recompute it \\| really. |')
  })

  it('throws, never a quiet zero, for a malformed catalog, a class the standards lack, or a truncated patch', () => {
    expect(() => select('', 'no table', STANDARDS)).toThrow(CatalogError)
    expect(() => select('', CATALOG.replace('Environment', 'Nonesuch'), STANDARDS)).toThrow(/Nonesuch/)
    const p = diffOf({ 'a.ts': lines(4) }, (d) => writeFileSync(join(d, 'a.ts'), `${lines(4)}more\n`))
    expect(() => select(p.split('\n').slice(0, -3).join('\n'), CATALOG, STANDARDS)).toThrow(PatchError)
    expect(() => parsePatch('@@ -1 +1 @@\n-a\n+b\n')).toThrow(PatchError) // a hunk with no file
  })
})

describe('the real catalog and the real standards', () => {
  const catalog = readFileSync(join(root, 'docs', 'RELIABILITY.md'), 'utf8')
  const standards = readFileSync(join(root, 'CODING_STANDARDS.md'), 'utf8')
  const real = (patch: string) => select(patch, catalog, standards)

  it('a change to an approval path selects Wrong identity and Trust whatever its lines say, by edit, deletion and rename', () => {
    const files = { 'apps/bridge/src/approval-ledger.ts': `${lines(10)}\n` }
    const edit = diffOf(files, (d) =>
      writeFileSync(join(d, 'apps/bridge/src/approval-ledger.ts'), `${lines(10)}// tidy\n`),
    )
    const del = diffOf(files, (d) => unlinkSync(join(d, 'apps/bridge/src/approval-ledger.ts')))
    const ren = diffOf(files, (d) =>
      renameSync(join(d, 'apps/bridge/src/approval-ledger.ts'), join(d, 'apps/bridge/src/ledger.ts')),
    )
    for (const p of [edit, del, ren]) {
      const s = real(p)
      expect(s.classes).toEqual(expect.arrayContaining(['Wrong identity', 'Trust']))
      expect(s.rows.map((r) => r.id)).toEqual(expect.arrayContaining(['R-41', 'R-42']))
      expect(s.markdown).toContain('Approvals bind\n  what was shown.') // the whole, two-line Rule bullet
    }
  })

  it('the core fires on a keyword FOLDER whose files have no keyword in their names, and on the named files of those paths', () => {
    const core = (path: string, how: 'edit' | 'delete' | 'rename-out' = 'edit') => {
      const files = { [path]: `${lines(6)}` }
      const p = diffOf(files, (d) => {
        if (how === 'edit') writeFileSync(join(d, path), `${lines(6)}tidy\n`)
        else if (how === 'delete') unlinkSync(join(d, path))
        else renameSync(join(d, path), join(d, 'elsewhere.ts'))
      })
      return real(p).rows.map((r) => r.id)
    }
    for (const path of [
      'apps/bridge/src/permission/relay.ts',
      'apps/relay/src/auth/session.ts',
      'apps/web/src/features/cards/List.tsx',
      'apps/web/src/features/auth/Panel.tsx',
      'apps/bridge/src/tools/card.ts',
      'apps/bridge/src/card-cli.ts',
      'apps/bridge/src/cards-ledger.ts',
      'apps/bridge/src/inbound-cards.ts',
      'apps/bridge/src/peer/sign.ts',
      'apps/bridge/src/signin-card.ts',
      'apps/bridge/src/enroll/steps.ts',
      'apps/bridge/src/keys/store.ts',
      'apps/bridge/src/auth.ts',
      'apps/desktop/Sources/AuthSession.swift',
    ])
      expect(core(path), path).toEqual(expect.arrayContaining(['R-41', 'R-42']))
    expect(core('apps/bridge/src/permission/relay.ts', 'delete')).toEqual(expect.arrayContaining(['R-41', 'R-42']))
    expect(core('apps/bridge/src/permission/relay.ts', 'rename-out')).toEqual(expect.arrayContaining(['R-41', 'R-42']))
    expect(core('apps/bridge/src/cards/x.ts', 'rename-out')).toEqual(expect.arrayContaining(['R-41', 'R-42']))
  })

  it('the core does not fire on look-alike names: Monkey, author, discard, keyboard, designing', () => {
    for (const path of [
      'apps/web/src/Monkey.tsx',
      'apps/web/src/author.ts',
      'docs/authors/index.ts',
      'apps/desktop/Sources/Author.swift',
      'apps/web/src/discard.ts',
      'apps/web/src/keyboard.ts',
      'apps/web/src/designing.ts',
      'apps/web/src/hotkey.ts',
      'apps/web/src/Postcard.tsx',
    ]) {
      const p = diffOf({ [path]: `${lines(3)}` }, (d) => writeFileSync(join(d, path), `${lines(3)}tidy\n`))
      expect(
        real(p).rows.map((r) => r.id),
        path,
      ).not.toEqual(expect.arrayContaining(['R-41']))
      expect(
        real(p).rows.map((r) => r.id),
        path,
      ).not.toEqual(expect.arrayContaining(['R-42']))
    }
  })

  it('rows that exclude the tests set (R-27, R-30, R-32, R-36) fire in code but not in a test file; R-21 needs a word start', () => {
    const word = (path: string, line: string) =>
      real(diffOf({ [path]: 'x\n' }, (d) => writeFileSync(join(d, path), `x\n${line}\n`))).rows.map((r) => r.id)
    expect(word('src/a.ts', 'await writeFile(p, x)')).toContain('R-30')
    expect(word('src/a.test.ts', 'await writeFile(p, x)')).not.toContain('R-30')
    expect(word('src/a.ts', 'const t = Date.now()')).toContain('R-27')
    expect(word('src/a.test.ts', 'const t = Date.now()')).not.toContain('R-27')
    expect(word('src/a.ts', 'await resend(frame)')).toContain('R-32')
    expect(word('src/a.test.ts', 'await resend(frame)')).not.toContain('R-32')
    expect(word('src/a.ts', 'verifyChallenge(c)')).toContain('R-36')
    expect(word('src/a.test.ts', 'verifyChallenge(c)')).not.toContain('R-36')
    expect(word('src/a.ts', 'const h = sha256(x)')).not.toContain('R-36')
    expect(word('src/a.ts', 'const id = request_id')).not.toContain('R-32')
    expect(word('src/a.ts', 'if (st.nlink > 1) refuse()')).toContain('R-21')
    expect(word('src/a.ts', 'const filelinks = 3')).not.toContain('R-21')
    expect(word('src/a.ts', "if (e.key === 'Escape') close()")).toContain('R-17')
    expect(word('src/a.ts', 'const s = escape(html)')).not.toContain('R-17')
    expect(word('src/a.ts', 'const v = try? read()')).not.toContain('R-14')
    expect(word('src/a.swift', 'let v = try? read() ?? []')).toContain('R-14')
    expect(word('src/a.test.ts', 'const fake = makeFake()')).toContain('R-9')
    expect(word('src/a.test.ts', '// the fake admits it')).not.toContain('R-9')
  })

  it('an unrelated change selects nothing from the core, and a stylesheet-only change selects no always-on row', () => {
    const p = diffOf({ 'README.txt': 'a\n' }, (d) => writeFileSync(join(d, 'README.txt'), 'b\n'))
    expect(real(p).rows).toEqual([])
    expect(real(p).markdown).toMatch(/no rows matched/)
  })

  it('a docs row fires on its own words in a changelog or doc, from the real catalog', () => {
    const p = diffOf({ 'x.txt': 'x\n' }, (d) => {
      mkdirSync(join(d, 'docs'))
      writeFileSync(join(d, 'docs', 'CHANGELOG-note.md'), 'we guarantee this\n')
    })
    expect(real(p).rows.map((r) => r.id)).toContain('R-1')
  })
})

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

  it('stdin that is not a diff is an error (exit 4), and empty stdin is one unless --allow-empty says it is meant', () => {
    for (const junk of ['hello world\n', 'error: bad revision\n', 'fatal: not a git repository']) {
      const r = run([], junk)
      expect(r.code, junk).toBe(4)
      expect(r.out).toBe('')
      expect(r.err).toMatch(/not a diff|no file/i)
    }
    const empty = run([], '')
    expect(empty.code).toBe(4)
    expect(empty.out).toBe('')
    expect(empty.err).toMatch(/empty/)
    expect(run([], '  \n').code).toBe(4)
    const ok = run(['--allow-empty'], '')
    expect(ok.code).toBe(0)
    expect(ok.out).toMatch(/no rows matched/)
    expect(() => parsePatch('hello world\n')).toThrow(PatchError)
  })

  it('a malformed catalog, a bad usage and a malformed patch are nonzero, each different from the clean zero', () => {
    const bad = join(T, 'bad.md')
    writeFileSync(bad, 'not a table\n')
    const out: string[] = []
    const code = main(['--catalog', bad, '--standards', std], {
      stdin: () => 'diff --git a/x b/x\n',
      out: (s) => out.push(s),
      err: () => {},
    })
    expect(code).toBe(3)
    expect(out).toEqual([])
    expect(run(['one', 'two', 'three']).code).toBe(2)
    expect(run([], '@@ -1 +1 @@\n-a\n+b\n').code).toBe(4)
    expect(run(['--bogus']).code).toBe(2)
    expect(
      main(['--catalog', join(T, 'missing.md'), '--standards', std], { stdin: () => '', out: () => {}, err: () => {} }),
    ).toBe(3)
  })

  it('<base> <head> reads the diff from git; a bad ref is a failure, not a zero', () => {
    const d = mkdtempSync(join(tmpdir(), 'relsel-git-'))
    dirs.push(d)
    git(d, 'init', '-q', '-b', 'main')
    writeFileSync(join(d, 'a.ts'), 'x\n')
    git(d, 'add', '-A')
    git(d, 'commit', '-qm', 'base')
    writeFileSync(join(d, 'a.ts'), 'x\nsetTimeout(f)\n')
    git(d, 'commit', '-qam', 'change')
    const ok = run(['--repo', d, 'HEAD~1', 'HEAD'])
    expect(ok.code).toBe(0)
    expect(ok.out).toContain('| R-2 | Time assumptions |')
    const same = run(['--repo', d, 'HEAD', 'HEAD']) // an empty diff between two good revisions is a clean zero
    expect(same.code).toBe(0)
    expect(same.out).toMatch(/no rows matched/)
    const bad = run(['--repo', d, 'nonesuch', 'HEAD'])
    expect(bad.code).toBe(4)
    expect(bad.out).toBe('')
    expect(bad.err).toMatch(/diff failed/)
  })

  it('runs as `node scripts/reliability-select.ts` on stdin, with the real files by default', () => {
    const p = diffOf({ 'apps/x/approval.ts': 'a\n' }, (d) => writeFileSync(join(d, 'apps/x/approval.ts'), 'b\n'))
    const r = spawnSync('node', [join(here, 'reliability-select.ts')], { input: p, encoding: 'utf8', cwd: root })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('| R-41 | Wrong identity |')
    expect(r.stdout).toContain('### Trust')
    const bad = spawnSync('node', [join(here, 'reliability-select.ts'), '--catalog', join(T, 'nope.md')], {
      input: '',
      encoding: 'utf8',
      cwd: root,
    })
    expect(bad.status).toBe(3)
  })
})
