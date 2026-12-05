// The reliability selector: which rows of docs/RELIABILITY.md a patch selects, printed as markdown with each selected class's
// Rule bullet from CODING_STANDARDS.md. No model, no network; the same `select` serves this command line, a brief writer and
// the reviewer eval (`reviewer-eval.ts run --select`).
//
//   node scripts/reliability-select.ts <base> <head>      the diff of <base>...<head>, read from git (in --repo <dir>, default .)
//   git diff <base>...<head> | node scripts/reliability-select.ts      a patch on stdin (an empty patch is a clean zero)
//     --allow-empty      an empty stdin is a clean zero (otherwise an error: a failed `git diff` upstream writes nothing)
//     --catalog <file>   --standards <file>   read these instead of docs/RELIABILITY.md and CODING_STANDARDS.md (to pin a
//                                             trusted revision when the change under review edits the catalog itself)
//
// Exit 0: rows printed, or the line "no rows matched" (a clean zero). 2: wrong usage. 3: the catalog or the standards cannot be
// read or are malformed. 4: git's diff failed, or the patch is malformed, not a diff at all, or empty without --allow-empty. Output goes to stdout only on exit 0.
//
// A row's regexes run on the added and removed lines only, one line at a time: never on unchanged context, file headers, or a
// binary payload, so `-U0` and `-U3` of one change select the same rows (docs/RELIABILITY.md, "Trigger syntax"). The patch
// reader is this file's own and not test-delta.ts's `parseDiff`: that one makes a file at `+++`, keeps one name, and so misses a
// pure rename, a binary change and a mode-only change, which carry no `---`/`+++` lines.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CatalogError, parseCatalog, parseStandards, pathMatches, type Row, termHolds } from './reliability-catalog.ts'

export class PatchError extends Error {}

/** One file of a patch: every name it had (old and new, never /dev/null) and its added and removed lines (no marker). */
export type FilePatch = { paths: string[]; lines: string[] }
export type Selection = { rows: Row[]; classes: string[]; markdown: string }

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

/** Reads a git-quoted path ("…" with C escapes and octal bytes) at the start of `s`: the path and what follows it. */
function readQuoted(s: string): [string, string] {
  const bytes: number[] = []
  let i = 1
  for (; i < s.length && s[i] !== '"'; i++) {
    const c = s[i] as string
    if (c !== '\\') {
      bytes.push(...Buffer.from(c))
      continue
    }
    const n = s[++i] as string
    if (/[0-7]/.test(n)) {
      const oct = /^[0-7]{1,3}/.exec(s.slice(i)) as RegExpExecArray
      bytes.push(Number.parseInt(oct[0], 8))
      i += oct[0].length - 1
    } else if (n in ESCAPES) bytes.push(ESCAPES[n] as number)
    else throw new PatchError(`unknown escape \\${n} in a quoted path`)
  }
  if (s[i] !== '"') throw new PatchError(`unterminated quoted path: ${s.slice(0, 40)}`)
  return [Buffer.from(bytes).toString('utf8'), s.slice(i + 1)]
}

/** A path as the rest of a `rename from` line, or a `---`/`+++` line: quoted, or plain up to a tab. */
function oneName(s: string): string {
  return s.startsWith('"') ? readQuoted(s)[0] : (s.split('\t')[0] as string)
}

const strip = (p: string) => p.replace(/^[ab]\//, '')

/** The two names of a `diff --git a/x b/y` line (quoted or plain; a plain pair is split where both halves agree). */
function headerNames(rest: string): string[] {
  if (rest.startsWith('"')) {
    const [a, after] = readQuoted(rest)
    const t = after.trimStart()
    return [strip(a), strip(t.startsWith('"') ? readQuoted(t)[0] : t)]
  }
  const q = rest.indexOf(' "')
  if (q >= 0) return [strip(rest.slice(0, q)), strip(readQuoted(rest.slice(q + 1))[0])]
  let first = -1
  for (let i = rest.indexOf(' b/'); i >= 0; i = rest.indexOf(' b/', i + 1)) {
    if (first < 0) first = i
    if (rest.slice(2, i) === rest.slice(i + 3)) return [strip(rest.slice(0, i)), strip(rest.slice(i + 1))]
  }
  if (first < 0) throw new PatchError(`cannot read the names in: diff --git ${rest.slice(0, 80)}`)
  return [strip(rest.slice(0, first)), strip(rest.slice(first + 1))]
}

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/**
 * The files of a `git diff` (any -U), or a plain unified diff. Hunk lengths come from the `@@` headers, so a removed line that
 * reads `-- x` (shown as `--- x`) is a line and not a header. Throws PatchError on a patch cut inside a hunk, a hunk with no
 * file, or a line a hunk cannot hold.
 */
export function parsePatch(patch: string): FilePatch[] {
  const out: Array<FilePatch & { names: Set<string>; sawOld: boolean }> = []
  const all = patch.split('\n')
  if (all.at(-1) === '') all.pop()
  let cur: (typeof out)[number] | undefined
  let old = 0
  let neu = 0
  const add = (name: string) => {
    if (name !== '/dev/null' && cur) cur.names.add(name)
  }
  for (const l of all) {
    if (old > 0 || neu > 0) {
      const c = l[0]
      if (c === '+') neu--
      else if (c === '-') old--
      else if (c === ' ' || l === '') {
        old--
        neu--
      } else if (c !== '\\') throw new PatchError(`a hunk ends early at: ${l.slice(0, 60)}`)
      if (old < 0 || neu < 0) throw new PatchError(`a hunk is longer than its header says at: ${l.slice(0, 60)}`)
      if (c === '+' || c === '-') (cur as (typeof out)[number]).lines.push(l.slice(1))
      continue
    }
    if (l.startsWith('diff --git ')) {
      cur = { paths: [], lines: [], names: new Set(), sawOld: false }
      out.push(cur)
      for (const n of headerNames(l.slice(11))) add(n)
    } else if (
      l.startsWith('rename from ') ||
      l.startsWith('rename to ') ||
      l.startsWith('copy from ') ||
      l.startsWith('copy to ')
    ) {
      add(oneName(l.slice(l.indexOf(' ', l.indexOf(' ') + 1) + 1)))
    } else if (l.startsWith('--- ')) {
      if (!cur || cur.sawOld) {
        cur = { paths: [], lines: [], names: new Set(), sawOld: false }
        out.push(cur)
      }
      cur.sawOld = true
      add(strip(oneName(l.slice(4))))
    } else if (l.startsWith('+++ ')) add(strip(oneName(l.slice(4))))
    else if (l.startsWith('@@')) {
      const m = HUNK.exec(l)
      if (!m) throw new PatchError(`cannot read the hunk header: ${l.slice(0, 60)}`)
      if (!cur) throw new PatchError('a hunk before any file')
      old = m[1] === undefined ? 1 : Number(m[1])
      neu = m[2] === undefined ? 1 : Number(m[2])
    }
  }
  if (old > 0 || neu > 0) throw new PatchError('the patch ends inside a hunk')
  if (!out.length && patch.trim() !== '')
    throw new PatchError('not a diff: no file header (diff --git or ---/+++) in the input')
  return out.map((f) => ({ paths: [...f.names], lines: f.lines }))
}

function rowMatches(row: Row, files: FilePatch[]): boolean {
  return row.trigger.some((alt) =>
    files.some((f) => {
      if (alt.path) {
        const t = alt.path
        if (!termHolds(t, f.paths)) return false
        return !alt.re || f.lines.some((l) => (alt.re as RegExp).test(l))
      }
      // a regex alone never reads prose, the eval's stored cases or patches
      if (f.paths.length && f.paths.every((p) => pathMatches({ kind: 'set', src: 'docs' }, p))) return false
      return f.lines.some((l) => (alt.re as RegExp).test(l))
    }),
  )
}

const cell = (s: string) => s.replace(/\|/g, '\\|')

/**
 * The rows `patch` selects from `catalog` (docs/RELIABILITY.md's text), once each in table order, as markdown (id, class, check;
 * never the incident), then the whole Rule bullet of each selected class once. Throws CatalogError (a malformed table, a class
 * the standards do not have) or PatchError: a failure is never a quiet zero.
 */
export function select(patch: string, catalog: string, standards: string): Selection {
  const rows = parseCatalog(catalog)
  const rules = parseStandards(standards)
  for (const r of rows)
    if (!rules.has(r.class)) throw new CatalogError(`${r.id}: class "${r.class}" is not a class of the standards`)
  const files = parsePatch(patch)
  const hit = rows.filter((r) => rowMatches(r, files))
  const classes = [...new Set(hit.map((r) => r.class))]
  if (!hit.length)
    return {
      rows: [],
      classes: [],
      markdown: 'Reliability checklist: no rows matched this change (a clean zero, not a failure).\n',
    }
  const md = [
    '## Reliability checklist: the rows selected for this change',
    '',
    '| id | class | check |',
    '|---|---|---|',
    ...hit.map((r) => `| ${r.id} | ${r.class} | ${cell(r.check)} |`),
    '',
    '## Rules of the selected classes',
    '',
    ...classes.flatMap((c) => [`### ${c}`, '', rules.get(c) as string, '']),
  ]
  return { rows: hit, classes, markdown: md.join('\n') }
}

export type Io = { stdin: () => string; out: (s: string) => void; err: (s: string) => void }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function main(
  argv: string[],
  io: Io = { stdin: () => readFileSync(0, 'utf8'), out: console.log, err: console.error },
): number {
  let catalog = join(ROOT, 'docs', 'RELIABILITY.md')
  let standards = join(ROOT, 'CODING_STANDARDS.md')
  let repo = process.cwd()
  let allowEmpty = false
  const pos: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    if (a === '--allow-empty') allowEmpty = true
    else if (a === '--catalog' || a === '--standards' || a === '--repo') {
      const v = argv[++i]
      if (v === undefined) {
        io.err(`reliability-select: ${a} needs a value`)
        return 2
      }
      if (a === '--catalog') catalog = resolve(v)
      else if (a === '--standards') standards = resolve(v)
      else repo = resolve(v)
    } else if (a.startsWith('--')) {
      io.err(`reliability-select: unknown option ${a}`)
      return 2
    } else pos.push(a)
  }
  if (pos.length !== 0 && pos.length !== 2) {
    io.err(
      'usage: reliability-select.ts [<base> <head>]  (or a patch on stdin)  [--catalog f] [--standards f] [--repo dir]',
    )
    return 2
  }
  let catalogText: string
  let standardsText: string
  try {
    catalogText = readFileSync(catalog, 'utf8')
    standardsText = readFileSync(standards, 'utf8')
  } catch (e) {
    io.err(`reliability-select: cannot read the catalog or the standards: ${(e as Error).message}`)
    return 3
  }
  let patch: string
  if (pos.length === 2) {
    try {
      patch = execFileSync(
        'git',
        [
          '-c',
          'diff.noprefix=false',
          '-c',
          'diff.mnemonicPrefix=false',
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          '-M',
          '-U0',
          `${pos[0]}...${pos[1]}`,
        ],
        { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (e) {
      io.err(`reliability-select: git diff failed: ${(e as Error).message.split('\n')[0]}`)
      return 4
    }
  } else {
    patch = io.stdin()
    if (patch.trim() === '' && !allowEmpty) {
      io.err('reliability-select: empty input: no patch on stdin (pass --allow-empty if an empty change is meant)')
      return 4
    }
  }
  try {
    io.out(select(patch, catalogText, standardsText).markdown)
    return 0
  } catch (e) {
    io.err(`reliability-select: ${(e as Error).message}`)
    return e instanceof PatchError ? 4 : 3
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv.slice(2))
