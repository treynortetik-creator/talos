// The one place that decides what a "line" is and which files count, so every size number in this repo agrees.
//
//   node scripts/size-report.ts            print the report
//   node scripts/size-report.ts --json     the same numbers as JSON
//
// A line is a physical line of a tracked file: each "\n" ends one, and a last line with no "\n" counts too. Blank lines and
// comments count. Nothing is stripped, so the number matches `wc -l` and what an editor shows.
//
// Which files: everything git tracks (`git ls-files`; a copy with no .git walks the folder instead). A file that is not added yet is
// not counted, and neither is build output a tool writes into the tree. Minus lockfiles, binaries, vendored code (`third_party`),
// art (the root `assets` folder) and captured fixtures. What is left is sorted into a group by path:
//   core      production code in apps/web, apps/bridge, apps/relay, packages/protocol, packages/integrations
//   desktop   the Swift Mac app (apps/desktop); mobile is the Capacitor shell (apps/mobile)
//   testkit   packages/testkit, the fakes and contract suites. Reported on its own line, never counted as core.
//   plugin    plugins/
//   tooling   scripts/, e2e harness, root config
//   tests     a package's test folder (`<apps|packages|plugins>/<name>/test`, `tests`, `test-contract`), `e2e/tests`, the Swift
//             `Tests` folders, or any file named *.test.* / *.spec.*. A production path that merely contains one of those words
//             (a `review-queue.tsx` screen, `SelfTest.swift`) stays production.
//   docs      Markdown
// A function is a TypeScript function, method, constructor, accessor or arrow function; its size is the lines from the
// first line of its declaration to its closing brace. A function with no name of its own (a callback passed as an
// argument) is not counted: its size is part of the function around it. The exception is a module-level function that is the
// value of an export or a variable (`export default () => {}`, `const A = memo((p) => ...)`): it is named after that export or
// variable. Only TypeScript (.ts, .tsx, .mts) is measured for functions; the other languages get file sizes only.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))

const SOURCE_EXT = /\.(ts|tsx|mts|mjs|js|swift|sh|py)$/
const TS_EXT = /\.(ts|tsx|mts)$/
const SKIP_PATH =
  /(^|\/)(node_modules|dist|\.dev)\/|^(third_party|assets)\/|^packages\/[^/]+\/fixtures\/|^(apps|packages|plugins)\/[^/]+\/test\/fixtures\/|(^|\/)pnpm-lock\.yaml$|\.(png|jpe?g|gif|webp|ico|woff2?|mp[34]|m4a|webm|mov|pdf|zip|snap|blend)$/
const TEST_PATH =
  /^(apps|packages|plugins)\/[^/]+\/(test|tests|test-contract)\/|^e2e\/tests\/|^apps\/desktop\/Tests\/|^apps\/mobile\/ios\/[^/]+\/Tests\/|(^|\/)__tests__\/|\.(test|spec)\.[a-z]+$/

export type Group = 'core' | 'desktop' | 'mobile' | 'testkit' | 'plugin' | 'tooling' | 'tests' | 'docs' | 'other'

/** Number of physical lines in a text. */
export function countLines(text: string): number {
  if (text === '') return 0
  let n = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++
  return text.endsWith('\n') ? n : n + 1
}

export function groupOf(path: string): Group {
  if (/\.md$/.test(path)) return 'docs'
  if (TEST_PATH.test(path)) return 'tests'
  if (path.startsWith('apps/desktop/')) return 'desktop'
  if (path.startsWith('apps/mobile/')) return 'mobile'
  if (path.startsWith('packages/testkit/')) return 'testkit'
  if (path.startsWith('plugins/')) return 'plugin'
  if (/^(apps\/(web|bridge|relay)|packages\/(protocol|integrations))\//.test(path)) return 'core'
  if (path.startsWith('scripts/') || path.startsWith('e2e/') || !path.includes('/')) return 'tooling'
  return 'other'
}

function walk(dir: string, base: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, base, out)
    else out.push(relative(base, full).split(sep).join('/'))
  }
}

/** Repo-relative paths of the files that count, sorted. */
export function listFiles(root: string = ROOT): string[] {
  let all: string[]
  if (existsSync(join(root, '.git'))) {
    // -z: a name with a newline or a quote in it still comes back whole. A deleted-but-listed file is skipped below.
    // Tracked files only: an untracked file is whatever a tool left in the tree (a build folder, a scratch copy), not the PR.
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
    }).toString()
    all = [...new Set(out.split('\0').filter(Boolean))]
  } else {
    all = []
    walk(root, root, all)
  }
  return all.filter((p) => !SKIP_PATH.test(p) && existsSync(join(root, p))).sort()
}

export interface FileSize {
  path: string
  lines: number
  group: Group
}

export interface FnSize {
  /** `path::name`, with `Class.method` for a method and `outer>inner` for a function nested in another named one. */
  id: string
  path: string
  lines: number
}

/**
 * Name for a module-level function that has none of its own: the variable or `export default` it is the value of, looking
 * through parentheses, `as` / `satisfies` and the call that wraps it (`memo(...)`, `forwardRef(...)`). With `viaCalls` false
 * only the parentheses and casts are looked through, so a callback inside a named function is never given a name.
 */
function wrappedName(node: ts.Node, viaCalls: boolean): string | undefined {
  let child: ts.Node = node
  for (let p: ts.Node | undefined = node.parent; p; child = p, p = p.parent) {
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isNonNullExpression(p)
    )
      continue
    if (viaCalls && ts.isCallExpression(p) && p.arguments.some((a) => a === child)) continue
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text
    if (ts.isExportAssignment(p)) return 'default'
    return undefined
  }
  return undefined
}

function nameOf(node: ts.Node, moduleLevel: boolean): string | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
    return node.name.getText()
  }
  if (ts.isFunctionDeclaration(node)) return 'default' // `export default function () {}`
  if (ts.isConstructorDeclaration(node)) return 'constructor'
  if (ts.isGetAccessorDeclaration(node)) return `get ${node.name.getText()}`
  if (ts.isSetAccessorDeclaration(node)) return `set ${node.name.getText()}`
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
    const p = node.parent
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text
    if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText()
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) return p.left.getText()
    return wrappedName(node, moduleLevel)
  }
  return undefined
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  )
}

/** Sizes of the named functions in one TypeScript source text. Two functions with one id get `#2`, `#3`, ... */
export function measureFunctions(path: string, text: string): FnSize[] {
  const sf = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const found: FnSize[] = []
  const seen = new Map<string, number>()
  const visit = (node: ts.Node, scope: string[], depth: number): void => {
    let next = scope
    if (isFunctionLike(node)) {
      const own = nameOf(node, depth === 0)
      if (own !== undefined) {
        const owner = ts.isClassLike(node.parent) && node.parent.name ? `${node.parent.name.text}.` : ''
        const name = `${scope.length ? `${scope.join('>')}>` : ''}${owner}${own}`
        const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line
        const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line
        const n = (seen.get(name) ?? 0) + 1
        seen.set(name, n)
        found.push({ id: `${path}::${name}${n > 1 ? `#${n}` : ''}`, path, lines: end - start + 1 })
        next = [...scope, own]
      }
    }
    // depth counts every function around a node, named or not: only a function with none around it is module level.
    ts.forEachChild(node, (c) => visit(c, next, isFunctionLike(node) ? depth + 1 : depth))
  }
  visit(sf, [], 0)
  return found
}

/**
 * Could a function of more than `limit` lines be in this text? A function is no longer than its file, so a shorter file need not be
 * parsed. The parser also ends a line at a lone \r, U+2028 and U+2029, so those count here, though `countLines` leaves them out.
 */
function canHoldOver(text: string, limit: number): boolean {
  let lines = 1
  for (const _ of text.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) if (++lines > limit) return true
  return lines > limit
}

export interface Report {
  files: FileSize[]
  totals: Record<string, number>
  /** Production files by group, source code only (Markdown excluded). */
  fileCounts: Record<string, number>
  filesOver: (limit: number) => FileSize[]
  /** Named functions of production TypeScript (not tests or the testkit). With a length, those of the files it had to parse. */
  functions: FnSize[]
}

/**
 * Measures the tree, reading each file once. Parsing is nearly all of the cost, so a caller that asks only about functions
 * longer than `functionLines` passes it, and the files too short to hold one are counted but not parsed.
 */
export function buildReport(root: string = ROOT, functionLines?: number): Report {
  const files: FileSize[] = []
  const functions: FnSize[] = []
  for (const path of listFiles(root)) {
    if (!SOURCE_EXT.test(path) && !/\.md$/.test(path)) continue
    const text = readFileSync(join(root, path), 'utf8')
    const group = groupOf(path)
    files.push({ path, lines: countLines(text), group })
    if (group === 'tests' || group === 'testkit' || group === 'docs' || !TS_EXT.test(path)) continue
    if (functionLines === undefined || canHoldOver(text, functionLines)) functions.push(...measureFunctions(path, text))
  }
  const totals: Record<string, number> = {}
  const fileCounts: Record<string, number> = {}
  for (const f of files) {
    totals[f.group] = (totals[f.group] ?? 0) + f.lines
    fileCounts[f.group] = (fileCounts[f.group] ?? 0) + 1
  }
  return {
    files,
    totals,
    fileCounts,
    functions,
    filesOver: (limit) => files.filter((f) => f.group !== 'tests' && f.group !== 'docs' && f.lines > limit),
  }
}

const ORDER: Group[] = ['core', 'testkit', 'desktop', 'mobile', 'plugin', 'tooling', 'tests', 'docs', 'other']
const fmt = (n: number) => n.toLocaleString('en-US')

export function formatReport(r: Report): string {
  const lines: string[] = []
  const rows = ORDER.filter((g) => r.totals[g] !== undefined)
  const code = rows.filter((g) => g !== 'docs').reduce((s, g) => s + (r.totals[g] ?? 0), 0)
  lines.push('Talos size report. A line is a physical line of a tracked file (see scripts/size-report.ts).', '')
  lines.push('group     files      lines')
  for (const g of rows)
    lines.push(`${g.padEnd(9)} ${fmt(r.fileCounts[g] ?? 0).padStart(5)} ${fmt(r.totals[g] ?? 0).padStart(10)}`)
  lines.push(`${'code'.padEnd(9)} ${''.padStart(5)} ${fmt(code).padStart(10)}  (every group above except docs)`)
  lines.push('')
  const big = r.filesOver(1000).sort((a, b) => b.lines - a.lines)
  lines.push(`Production files over 1,000 lines: ${big.length}`)
  for (const f of big) lines.push(`  ${fmt(f.lines).padStart(6)}  ${f.path}`)
  const fns = r.functions.filter((f) => f.lines > 300).sort((a, b) => b.lines - a.lines)
  lines.push('', `Production TypeScript functions over 300 lines: ${fns.length}`)
  for (const f of fns) lines.push(`  ${fmt(f.lines).padStart(6)}  ${f.id}`)
  const over500 = r.filesOver(500).length
  const fnOver100 = r.functions.filter((f) => f.lines > 100).length
  lines.push('', `Report only: ${over500} production files over 500 lines, ${fnOver100} functions over 100 lines.`)
  return `${lines.join('\n')}\n`
}

// realpath: run through a symlinked folder (macOS /tmp, /var), argv[1] and import.meta.url differ and the report would print nothing.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv.includes('--json')) {
    const r = buildReport(ROOT, 300)
    process.stdout.write(
      `${JSON.stringify({ totals: r.totals, fileCounts: r.fileCounts, filesOver1000: r.filesOver(1000), functionsOver300: r.functions.filter((f) => f.lines > 300) }, null, 2)}\n`,
    )
  } else {
    process.stdout.write(formatReport(buildReport(ROOT, 100))) // formatReport counts the functions over 100 lines
  }
}
