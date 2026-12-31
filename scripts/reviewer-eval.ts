// The reviewer eval (evals/reviewer/README.md): past changes that hid a real bug, and the finding a review should produce for
// each. For every case the change is staged in a fresh repository made from the tree before it (no history, so the review
// cannot find the fix), a headless Claude Code reviews it with the prompt, and the answer is scored (reviewer-eval-score.ts).
//
//   node scripts/reviewer-eval.ts run [--case <id>]... [--model opus] [--prompt <path>] [--max-cases <n>] [--claude <bin>]
//                                     [--select] [--max-turns <n>] [--timeout-s <n>] [--cases <dir>] [--repo <dir>] [--out <dir>]
//                                     [--claude-args '<JSON array of extra arguments>']   e.g. '["--settings","<file>"]'
//   The spawned claude runs with --strict-mcp-config (no MCP server of the machine's own) and the extra arguments after it.
//   Every prompt also carries CODING_STANDARDS.md as of the repo's HEAD (the case trees do not have it). --select (a bare flag)
//   replaces the prompt's "Where defects hide" checklist with the rows scripts/reliability-select.ts picks for that case's
//   change.patch (docs/RELIABILITY.md at HEAD); the two arms then differ only in the checklist. A case that could not be reviewed
//   (staging error, timeout, max-turns exit, unparsable answer) is `incomplete`, never a miss.
//   node scripts/reviewer-eval.ts check [--cases <dir>]       every case is well formed and its patch is there
//   node scripts/reviewer-eval.ts compare <run folder> <run folder>   two runs side by side (a prompt change, before and after)
//   node scripts/reviewer-eval.ts add <id> --base <sha> (--buggy <sha> | --patch <file>) [--fix <sha>] [--title <text>]
//
// Never run by the gate or CI (each case is a paid review); results go to evals/reviewer/results/ (gitignored).
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Selection, select } from './reliability-select.ts'
import {
  type Case,
  type CaseScore,
  caseProblems,
  parseReview,
  type Review,
  type RunScore,
  scoreCase,
  scoreRun,
  TOP,
} from './reviewer-eval-score.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EVALS = join(ROOT, 'evals', 'reviewer')

/** The cases added after prompt.md was tuned (evals/reviewer/README.md, "Held out"): reported apart from the rest. */
export const HELD_OUT = [
  'files-put-unlink-race',
  'setting-sources-instructions',
  'wsl-interop-vm-wide',
  'wsl-mount-propagation',
]

type Opts = {
  cases: string
  repo: string
  out: string
  prompt: string
  model: string
  claude: string
  maxTurns: number
  timeoutS: number
  maxCases: number
  only: string[]
  /** Extra arguments for the spawned claude (`--claude-args`, a JSON array of strings). */
  claudeArgs: string[]
  /** `--select`: the checklist section is replaced by the selector's rows for each case's change. */
  select: boolean
}

function parseArgs(argv: string[]): { cmd: string; rest: string[]; o: Opts; flags: Record<string, string> } {
  const o: Opts = {
    cases: join(EVALS, 'cases'),
    repo: ROOT,
    out: join(EVALS, 'results'),
    prompt: join(EVALS, 'prompt.md'),
    model: 'opus',
    claude: 'claude',
    maxTurns: 60,
    timeoutS: 1200,
    maxCases: Number.POSITIVE_INFINITY,
    only: [],
    claudeArgs: [],
    select: false,
  }
  const flags: Record<string, string> = {}
  const rest: string[] = []
  const [cmd = 'help', ...args] = argv
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (!a.startsWith('--')) {
      rest.push(a)
      continue
    }
    if (a === '--select') {
      o.select = true // a bare flag: it must not take the next argument as its value
      continue
    }
    const v = args[++i]
    if (v === undefined) throw new Error(`${a} needs a value`)
    if (a === '--case') o.only.push(v)
    else if (a === '--cases') o.cases = resolve(v)
    else if (a === '--repo') o.repo = resolve(v)
    else if (a === '--out') o.out = resolve(v)
    else if (a === '--prompt') o.prompt = resolve(v)
    else if (a === '--model') o.model = v
    else if (a === '--claude') o.claude = v
    else if (a === '--max-turns') o.maxTurns = Number(v)
    else if (a === '--timeout-s') o.timeoutS = Number(v)
    else if (a === '--max-cases') o.maxCases = Number(v)
    else if (a === '--claude-args') {
      let parsed: unknown
      try {
        parsed = JSON.parse(v)
      } catch {
        throw new Error('--claude-args takes a JSON array of strings')
      }
      if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string'))
        throw new Error('--claude-args takes a JSON array of strings')
      o.claudeArgs = parsed as string[]
    } else flags[a.slice(2)] = v
  }
  return { cmd, rest, o, flags }
}

export function loadCases(dir: string): Array<{ patch: string; c: Case; problems: string[] }> {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, 'case.json')))
    .sort()
    .map((d, _i, ids) => {
      const at = join(dir, d)
      let c: Case
      try {
        c = JSON.parse(readFileSync(join(at, 'case.json'), 'utf8')) as Case
      } catch (e) {
        return { patch: '', c: { id: d } as Case, problems: [`case.json does not parse: ${(e as Error).message}`] }
      }
      const problems = caseProblems(c)
      if (c.id !== d) problems.push(`id ${c.id} is not its folder's name ${d}`)
      const source = c.patch_from ?? d
      const patch = ids.includes(source) ? join(dir, source, 'change.patch') : ''
      if (!existsSync(patch)) problems.push('no change.patch')
      return { patch, c, problems }
    })
}

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'eval',
  GIT_AUTHOR_EMAIL: 'eval@example.com',
  GIT_COMMITTER_NAME: 'eval',
  GIT_COMMITTER_EMAIL: 'eval@example.com',
}
function run(cmd: string, args: string[], cwd: string, input?: Buffer) {
  const r = spawnSync(cmd, args, { cwd, env: gitEnv, input, maxBuffer: 512 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr?.toString().slice(0, 500)}`)
  return r.stdout
}

/** A repository holding only the tree at `base` (one commit, no history) with the case's patch staged on top. */
export function stage(repo: string, base: string, patch: string): string {
  const at = mkdtempSync(join(tmpdir(), 'reviewer-eval-'))
  // the eval's own folder is left out: a case whose base is later than it would otherwise hand the review its answers
  const tree = run('git', ['archive', '--format=tar', base, '--', '.', ':(exclude)evals'], repo)
  run('tar', ['-x', '-C', at], at, tree)
  run('git', ['init', '-q', '-b', 'main'], at)
  run('git', ['add', '-A'], at)
  run('git', ['commit', '-q', '--no-verify', '-m', 'before the change'], at)
  run('git', ['apply', '--index', '--whitespace=nowarn', patch], at)
  return at
}

/** Removes a case's temp repository. Never throws: a folder that will not go (a process still writing in it) is retried,
 * then left, and named, so one case cannot end the run. */
export function cleanUp(at: string, rm: typeof rmSync = rmSync): void {
  try {
    rm(at, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (e) {
    console.error(`could not remove ${at} (${(e as Error).message}); left in place`)
  }
}

/** One review's outcome. `incomplete` says why there is no review to score (not a miss); turns and cost are what it spent. */
type Reviewed = {
  review: Review | null
  raw: string
  error?: string
  incomplete?: string
  turns?: number
  cost?: number
}

/** The review's answer: Claude Code's `--output-format json` result text, read as the review's JSON. */
function review(o: Opts, at: string, prompt: string): Reviewed {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k]
  const task = `${prompt}\n\n---\nThe change to review is staged in this repository: run \`git diff --cached\` to see it.`
  const r = spawnSync(
    o.claude,
    [
      '-p',
      task,
      '--model',
      o.model,
      '--output-format',
      'json',
      '--max-turns',
      String(o.maxTurns),
      '--allowedTools',
      'Read,Grep,Glob,Bash(git diff:*),Bash(git show:*),Bash(git log:*),Bash(git status:*),Bash(ls:*)',
      '--disallowedTools',
      'Edit,Write,NotebookEdit,WebFetch,WebSearch',
      // no MCP server from this machine's own config: a messaging plugin's poller, say, must not start a second time
      '--strict-mcp-config',
      ...o.claudeArgs,
    ],
    { cwd: at, env, encoding: 'utf8', timeout: o.timeoutS * 1000, maxBuffer: 64 * 1024 * 1024 },
  )
  const raw = r.stdout ?? ''
  if (r.error) {
    const timedOut = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
    return {
      review: null,
      raw,
      error: r.error.message,
      incomplete: timedOut ? 'timeout' : `claude did not run: ${r.error.message}`,
    }
  }
  let text = raw
  let turns: number | undefined
  let cost: number | undefined
  let subtype: string | undefined
  let isError = false
  try {
    const j = JSON.parse(raw) as {
      result?: unknown
      num_turns?: unknown
      total_cost_usd?: unknown
      subtype?: unknown
      is_error?: unknown
    }
    if (typeof j.result === 'string') text = j.result
    if (typeof j.num_turns === 'number') turns = j.num_turns
    if (typeof j.total_cost_usd === 'number') cost = j.total_cost_usd
    if (typeof j.subtype === 'string') subtype = j.subtype
    isError = j.is_error === true
  } catch {
    // not Claude Code's JSON envelope: read the output as the answer itself
  }
  const spent = { turns, cost }
  if (subtype === 'error_max_turns')
    return { review: null, raw, error: 'max-turns exit', incomplete: `max-turns exit (${o.maxTurns} turns)`, ...spent }
  if (isError)
    return {
      review: null,
      raw,
      error: `claude reported an error (${subtype ?? 'no subtype'})`,
      incomplete: `claude reported an error (${subtype ?? 'no subtype'})`,
      ...spent,
    }
  const v = parseReview(text)
  if (v) return { review: v, raw, ...spent }
  const error = `no review JSON in the answer (exit ${r.status})`
  return { review: null, raw, error, incomplete: `unparsable review: ${error}`, ...spent }
}

const CHECKLIST = /^## Where defects hide[^\n]*\n[\s\S]*?(?=^## )/m

/**
 * The prompt a case is reviewed with: `base` plus the pinned CODING_STANDARDS.md text (before its "## Output" section, or at the
 * end), in both arms. With `selection` (the selector's markdown) the "Where defects hide" checklist section is replaced by it,
 * and by nothing else; a prompt with no such section cannot be swapped and throws.
 */
export function buildPrompt(base: string, standards: string, selection?: string): string {
  let text = base
  if (selection !== undefined) {
    if (!CHECKLIST.test(text))
      throw new Error('--select needs a "## Where defects hide" section in the prompt to replace')
    text = text.replace(
      CHECKLIST,
      () =>
        `## Where defects hide: the rows selected for this change\n\n${selection.trimEnd()}\n\n` +
        'If the change plainly breaks another class of the failure classes below, name that too.\n\n',
    )
  }
  const section = `## The failure classes (CODING_STANDARDS.md, pinned)\n\n${standards.trimEnd()}\n\n`
  const at = text.search(/^## Output/m)
  return at < 0 ? `${text.trimEnd()}\n\n${section}` : `${text.slice(0, at)}${section}${text.slice(at)}`
}

function readPinned(repo: string, file: string): string | undefined {
  try {
    return pinned(repo, file)
  } catch {
    return undefined
  }
}

/** A file of the repo as of its HEAD (what the eval pins, so a working-tree edit never moves a run). */
function pinned(repo: string, file: string): string {
  return run('git', ['show', `HEAD:${file}`], repo).toString()
}

function cmdRun(o: Opts): number {
  const all = loadCases(o.cases)
  const bad = all.filter((x) => x.problems.length)
  for (const b of bad) console.error(`case ${b.c.id}: ${b.problems.join('; ')}`)
  if (bad.length) return 2
  const chosen = all.filter((x) => !o.only.length || o.only.includes(x.c.id)).slice(0, o.maxCases)
  if (!chosen.length) {
    console.error('no case to run')
    return 2
  }
  const basePrompt = readFileSync(o.prompt, 'utf8')
  let standards: string
  let catalog = ''
  try {
    standards = pinned(o.repo, 'CODING_STANDARDS.md')
    if (o.select) {
      catalog = pinned(o.repo, 'docs/RELIABILITY.md')
      select('', catalog, standards) // a malformed catalog stops the run before any case is paid for
      buildPrompt(basePrompt, standards, '')
    }
  } catch (e) {
    console.error(`cannot set up the prompt: ${(e as Error).message}`)
    return 2
  }
  const sha = (t: string) => createHash('sha256').update(t).digest('hex')
  // what this run was built from: a comparison of two runs is only fair when these agree
  const pins = {
    head: run('git', ['rev-parse', 'HEAD'], o.repo).toString().trim(),
    standards_sha256: sha(standards),
    catalog_sha256: sha(catalog || (readPinned(o.repo, 'docs/RELIABILITY.md') ?? '')),
    prompt_sha256: sha(basePrompt),
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const out = join(o.out, `${stamp}-${o.model}${o.select ? '-select' : ''}`)
  mkdirSync(out, { recursive: true })
  const scores: CaseScore[] = []
  const incomplete: Array<{ id: string; reason: string }> = []
  const usage: Array<{
    id: string
    turns?: number
    cost_usd?: number
    spend_unknown?: true
    seconds: number
    selected?: string[]
    incomplete?: string
  }> = []
  for (const { patch, c } of chosen) {
    const t0 = Date.now()
    let at: string | undefined
    let selection: Selection | undefined
    let r: Reviewed | undefined
    let reason: string | undefined
    try {
      at = stage(o.repo, c.base, patch)
      selection = o.select ? select(readFileSync(patch, 'utf8'), catalog, standards) : undefined
      r = review(o, at, buildPrompt(basePrompt, standards, selection?.markdown))
      reason = r.incomplete
      writeFileSync(join(out, `${c.id}.raw.txt`), r.raw)
    } catch (e) {
      reason = `staging error: ${(e as Error).message}`
    } finally {
      if (at) cleanUp(at)
    }
    const seconds = Math.round((Date.now() - t0) / 1000)
    const s = reason || !r?.review ? undefined : scoreCase(c, r.review)
    if (s) scores.push(s)
    else incomplete.push({ id: c.id, reason: reason ?? 'no review' })
    // a review that ran but reported no cost (a timeout, say) spent something unknown; a case never run spent nothing
    const spendUnknown = r !== undefined && r.cost === undefined && !r.incomplete?.startsWith('claude did not run')
    usage.push({
      id: c.id,
      turns: r?.turns,
      cost_usd: r?.cost,
      ...(spendUnknown ? { spend_unknown: true as const } : {}),
      seconds,
      selected: selection?.rows.map((x) => x.id),
      incomplete: reason,
    })
    const rec = {
      case: c.id,
      score: s ?? null,
      review: r?.review ?? null,
      error: r?.error ?? reason,
      incomplete: reason,
      seconds,
      turns: r?.turns,
      cost_usd: r?.cost,
      selected: selection?.rows.map((x) => x.id),
    }
    writeFileSync(join(out, `${c.id}.json`), `${JSON.stringify(rec, null, 2)}\n`)
    console.log(
      s
        ? `${s.hit ? 'HIT ' : s.near ? 'NEAR' : 'MISS'}  ${c.id}  findings=${s.findings}${rec.error ? `  (${rec.error})` : ''}`
        : `INCOMPLETE  ${c.id}  (${reason})`,
    )
  }
  const total = scoreRun(scores)
  const heldIds = chosen.map((x) => x.c.id).filter((id) => HELD_OUT.includes(id))
  const part = (held: boolean) => {
    const ids = chosen.map((x) => x.c.id).filter((id) => HELD_OUT.includes(id) === held)
    const { perCase: _perCase, ...run } = scoreRun(scores.filter((x) => ids.includes(x.id)))
    return { ids, ...run, incomplete: incomplete.filter((x) => ids.includes(x.id)).length }
  }
  const sumOf = (k: 'turns' | 'cost_usd') => usage.reduce((a, u) => a + (u[k] ?? 0), 0)
  const spend = {
    turns: sumOf('turns'),
    cost_usd: sumOf('cost_usd'),
    unknown: usage.filter((u) => u.spend_unknown).map((u) => u.id),
  }
  const split = { main: part(false), heldOut: part(true) }
  writeFileSync(
    join(out, 'summary.json'),
    `${JSON.stringify({ model: o.model, prompt: o.prompt, select: o.select, pins, ...total, incomplete, spend, usage, split }, null, 2)}\n`,
  )
  const pct = (x: number) => `${(x * 100).toFixed(0)}%`
  const line = (name: string, p: ReturnType<typeof part>) =>
    `${name}: recall ${p.hits}/${p.cases} (${pct(p.recall)}), findings found ${pct(p.findingRecall)}${p.incomplete ? `, ${p.incomplete} incomplete` : ''}`
  console.log(
    `\nrecall ${total.hits}/${total.cases} (${pct(total.recall)}), findings found ${pct(total.findingRecall)}, ` +
      `hit@${TOP} ${total.hitAtTop}/${total.cases}, precision@${TOP} ${pct(total.precisionAtTop)}\n` +
      `severity: exact ${pct(total.severityAgreement)}, higher ${pct(total.severityOverShare)}, lower ${pct(total.severityUnderShare)}; ` +
      `findings per case ${total.findingsPerCase.toFixed(1)} (${total.unmatchedPerCase.toFixed(1)} unmatched), decoys flagged ${total.decoysFlagged}\n` +
      `${line('rest', split.main)}\n${line(`held out (${heldIds.length})`, split.heldOut)}\n` +
      `incomplete ${incomplete.length} (not scored); spend: turns ${spend.turns}, cost $${spend.cost_usd.toFixed(2)}` +
      `${spend.unknown.length ? ` (a lower bound: spend unknown for: ${spend.unknown.join(', ')})` : ''}\n${out}`,
  )
  return 0
}

function cmdCheck(o: Opts): number {
  const all = loadCases(o.cases)
  let bad = 0
  for (const x of all) {
    if (x.problems.length) {
      bad++
      console.error(`case ${x.c.id}: ${x.problems.join('; ')}`)
    }
  }
  console.log(`${all.length} cases, ${bad} with problems`)
  return bad || !all.length ? 1 : 0
}

function cmdAdd(o: Opts, rest: string[], flags: Record<string, string>): number {
  const id = rest[0]
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error('add <id>: lower-case letters, digits and -')
  if (!flags.base) throw new Error('add needs --base <sha> (the tree before the change)')
  // pinned to the full sha: a case must not move when a branch does
  const base = run('git', ['rev-parse', '--verify', `${flags.base}^{commit}`], o.repo)
    .toString()
    .trim()
  const at = join(o.cases, id)
  if (existsSync(at)) throw new Error(`${at} is there already`)
  mkdirSync(at, { recursive: true })
  const patch = flags.patch
    ? readFileSync(resolve(flags.patch))
    : run('git', ['diff', '--binary', base, flags.buggy ?? 'HEAD'], o.repo)
  writeFileSync(join(at, 'change.patch'), patch)
  const c: Case = {
    id,
    title: flags.title ?? id,
    base,
    buggy: flags.buggy ?? 'uncommitted',
    fix: flags.fix ?? '',
    expect: [{ file: 'FILL IN', severity: 'high', must: [['FILL IN']] }],
  }
  writeFileSync(join(at, 'case.json'), `${JSON.stringify(c, null, 2)}\n`)
  writeFileSync(join(at, 'README.md'), `# ${c.title}\n\nWhat the bug was, and what caught it.\n`)
  console.log(`wrote ${at}: fill in case.json's expect and README.md`)
  return 0
}

type Pins = { head?: string; standards_sha256?: string; catalog_sha256?: string; prompt_sha256?: string }
type Summary = ReturnType<typeof scoreRun> & {
  prompt?: string
  pins?: Pins
  spend?: { turns: number; cost_usd: number; unknown?: string[] }
  incomplete?: Array<{ id: string; reason: string }>
}

/**
 * Two runs side by side: per case HIT/NEAR/MISS, hit@TOP and findings; then the totals over the cases complete in BOTH runs
 * (a case that could not be reviewed in one run says nothing about the other), the unpaired cases apart, spend, and, first of
 * all, a warning when the runs were not built from the same HEAD and standards.
 */
export function compare(a: string, b: string): string[] {
  const read = (d: string) => {
    const summary = JSON.parse(readFileSync(join(d, 'summary.json'), 'utf8')) as Summary
    return { summary, by: new Map(summary.perCase.map((c) => [c.id, c])) }
  }
  const x = read(a)
  const y = read(b)
  const warn: string[] = []
  const px = x.summary.pins
  const py = y.summary.pins
  if (!px?.head || !py?.head)
    warn.push(
      'WARNING: what the runs pinned (HEAD, standards, catalog) is not recorded in both: the comparison may not be fair',
    )
  else {
    if (px.head !== py.head)
      warn.push(`WARNING: the runs pinned a different HEAD (${px.head.slice(0, 9)} vs ${py.head.slice(0, 9)})`)
    if (px.standards_sha256 !== py.standards_sha256)
      warn.push('WARNING: the runs pinned different CODING_STANDARDS.md text: the comparison is not like for like')
  }
  const mark = (c: CaseScore | undefined) => (!c ? '-' : c.hit ? 'HIT' : c.near ? 'NEAR' : 'MISS')
  const ids = [...new Set([...x.by.keys(), ...y.by.keys()])].sort()
  const lines = [...warn, `case | ${a} | ${b}`]
  for (const id of ids) {
    const p = x.by.get(id)
    const q = y.by.get(id)
    lines.push(
      `${id} | ${mark(p)} top=${p?.hitAtTop ? 'y' : 'n'} n=${p?.findings ?? '-'} | ${mark(q)} top=${q?.hitAtTop ? 'y' : 'n'} n=${q?.findings ?? '-'}`,
    )
  }
  const paired = ids.filter((id) => x.by.has(id) && y.by.has(id))
  const px2 = scoreRun(paired.map((id) => x.by.get(id) as CaseScore))
  const py2 = scoreRun(paired.map((id) => y.by.get(id) as CaseScore))
  lines.push(`paired over ${paired.length} cases (complete in both runs)`)
  const pct = (v: number) => `${(v * 100).toFixed(0)}%`
  for (const [k, f] of [
    ['recall', (s: RunScore) => pct(s.recall)],
    ['findings found', (s: RunScore) => pct(s.findingRecall)],
    [`hit@${TOP}`, (s: RunScore) => `${s.hitAtTop}/${s.cases}`],
    [`precision@${TOP}`, (s: RunScore) => pct(s.precisionAtTop)],
    ['severity exact', (s: RunScore) => pct(s.severityAgreement)],
    ['findings per case', (s: RunScore) => s.findingsPerCase.toFixed(1)],
  ] as const)
    lines.push(`${k}: ${f(px2)} -> ${f(py2)}`)
  const heldIds = paired.filter((id) => HELD_OUT.includes(id))
  const held = (r: typeof x) => `${heldIds.filter((id) => r.by.get(id)?.hit).length}/${heldIds.length}`
  lines.push(`held out recall (paired): ${held(x)} -> ${held(y)}`)
  const why = (r: typeof x, id: string) => (r.summary.incomplete?.some((i) => i.id === id) ? 'incomplete' : 'not run')
  const unpaired = ids
    .filter((id) => !paired.includes(id))
    .map((id) =>
      x.by.has(id)
        ? `${id} (${why(y, id) === 'incomplete' ? 'incomplete in the second run' : 'first run only'})`
        : `${id} (${why(x, id) === 'incomplete' ? 'incomplete in the first run' : 'second run only'})`,
    )
  if (unpaired.length) lines.push(`unpaired: ${unpaired.join('; ')}`)
  const spend = (d: Summary) =>
    d.spend
      ? `turns ${d.spend.turns}, $${d.spend.cost_usd.toFixed(2)}${d.spend.unknown?.length ? ` (lower bound: unknown for ${d.spend.unknown.length})` : ''}`
      : '-'
  lines.push(`spend: ${spend(x.summary)} -> ${spend(y.summary)}`)
  lines.push(`incomplete: ${x.summary.incomplete?.length ?? '-'} -> ${y.summary.incomplete?.length ?? '-'}`)
  return lines
}

export function main(argv: string[]): number {
  const { cmd, rest, o, flags } = parseArgs(argv)
  if (cmd === 'compare') {
    if (rest.length !== 2) throw new Error('compare <run folder> <run folder>')
    for (const l of compare(resolve(rest[0] as string), resolve(rest[1] as string))) console.log(l)
    return 0
  }
  if (cmd === 'run') return cmdRun(o)
  if (cmd === 'check') return cmdCheck(o)
  if (cmd === 'add') return cmdAdd(o, rest, flags)
  console.log(
    readFileSync(fileURLToPath(import.meta.url), 'utf8')
      .split('\n')
      .slice(0, 10)
      .join('\n'),
  )
  return cmd === 'help' ? 0 : 64
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exit(main(process.argv.slice(2)))
