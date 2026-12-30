// scripts/red-triage-parse.ts: the failing tests a CI job's log names, with where each one is and its first error (scripts/red-triage.ts).
// Read-only text work. Covered: Playwright (the list reporter, also the e2e package's, without a project), bun's per-file runs
// (scripts/ci-local/jobs-check.sh, apps/bridge/scripts/test-parallel.ts), Vitest's default reporter and Swift Testing. The same
// formats scripts/ci-alert-tests.pl names tests from; this keeps the file, the line and the error text too. Not parsed: Python
// unittest (the kit's) and the jobs' own shell lines. A scripts/gate.sh log is the same tools' output between its own "gate: ..." lines:
// the Playwright package comes from the step's name there (gatePackage), and looksLikeGate, gateSha and gateRefusal read the gate's own lines.

export type RunnerKind = 'playwright' | 'bun' | 'vitest' | 'swift'
export interface Failure {
  runner: RunnerKind
  /** the package folder a Playwright run starts in, from the repository's top ('' when the log did not say) */
  dir: string
  /** the test file as the log names it, from the repository's top when the log said which package it ran in */
  path: string
  line?: number
  /** a Playwright project (iphone) or a Vitest project (scripts) */
  project?: string
  name: string
  /** the first line of the error ('' when the log has none) */
  firstError: string
  /** the error block, cut at 4000 characters: what the pattern table reads */
  error: string
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const CAP = 4000
const BUN_ROOT = 'apps/bridge/'

export const failureKey = (f: Pick<Failure, 'runner' | 'project' | 'path' | 'name'>): string =>
  [f.runner, f.project ?? '', f.path, f.name].join('\u0000')

const firstLine = (lines: string[]): string => lines.map((l) => l.trim()).find((l) => l !== '') ?? ''
const cap = (s: string) => (s.length > CAP ? s.slice(0, CAP) : s)

/** The folder a "> pkg test:e2e /abs/path" line ran in, from the repository's top: the scratch checkout's folder is the root. */
function relativeDir(abs: string): string {
  const m = abs.match(/\/talos-ci-[0-9a-f]+\.[^/]+(\/.*)?$/)
  if (m) return (m[1] ?? '').replace(/^\//, '')
  const tail = abs.match(/\/((?:apps|packages)\/[^/]+|e2e)$/)
  return tail ? tail[1] : ''
}

/** The gate's own step line: "gate: tests (e2e specs) ..." (scripts/gate.sh, step). Its name says which package a Playwright step runs in. */
const GATE_STEP = /^gate: tests \((.*)\) \.\.\.$/
const gatePackage = (step: string): string =>
  /^(?:every )?e2e spec/.test(step) ? 'e2e' : /^web browser specs/.test(step) ? 'apps/web' : ''

const PW_FAIL = /^\s*✘\s+\d+\s+(?:\[([^\]]+)\]\s+›\s+)?(\S+?):(\d+):\d+\s+›\s+(.*)$/
const PW_TIMING = /\s*\((?:\d+(?:\.\d+)?(?:ms|s|m|h))\)\s*$/
const PW_RETRY = /\s*\(retry #\d+\)\s*$/

function playwright(lines: string[]): Failure[] {
  const out: Failure[] = []
  const seen = new Set<string>()
  const blocks = new Map<string, string[]>()
  let dir = ''
  let open: string[] | undefined
  for (const raw of lines) {
    const g = raw.match(/^::group::\S+ : test:(?:e2e|browser) (\S+)$/)
    const h = raw.match(/^> \S+ test(?::\w+)? (\/\S+)$/)
    const gs = raw.match(GATE_STEP)
    if (g) dir = g[1]
    else if (h) dir = relativeDir(h[1])
    else if (gs) dir = gatePackage(gs[1])
    const head = raw.match(/^ {2}\d+\) (.*)$/)
    if (head) {
      open = []
      blocks.set(head[1].replace(PW_RETRY, '').trim(), open)
      continue
    }
    if (open && /^ {2}(\d+ (failed|passed|skipped|flaky|did not run|interrupted))\b/.test(raw)) open = undefined
    if (open) open.push(raw)
    const m = raw.match(PW_FAIL)
    if (!m) continue
    const [, project, file, line, rest] = m
    const name = rest.replace(PW_TIMING, '').replace(PW_RETRY, '').replace(PW_TIMING, '').trim()
    const f: Failure = {
      runner: 'playwright',
      dir,
      path: dir ? `${dir}/${file}` : file,
      line: Number(line),
      ...(project ? { project } : {}),
      name,
      firstError: '',
      error: '',
    }
    const k = failureKey(f)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(f)
  }
  for (const f of out) {
    const file = f.dir && f.path.startsWith(`${f.dir}/`) ? f.path.slice(f.dir.length + 1) : f.path
    const header = `${f.project ? `[${f.project}] › ` : ''}${file}:${f.line}:`
    for (const [h, body] of blocks) {
      if (!h.startsWith(header) || !h.endsWith(`› ${f.name}`)) continue
      f.firstError = firstLine(body)
      f.error = cap(body.join('\n').trim())
      break
    }
  }
  return out
}

// The file bun is running: the GitHub runner's "::group::<file>:", or, with no group lines (a plain `bun test`), its own "<file>:" header.
const BUN_GROUP = /^::group::(.+?):$/
const BUN_HEADER = /^((?:[\w.@-]+\/)*[\w.@-]+\.(?:test|spec)\.[cm]?[jt]sx?):$/
/** The line of the first stack frame that is in the test file itself (a helper's frame, or a ::error naming a helper, is not the test's). */
const frameLine = (lines: string[], file: string): number | undefined => {
  for (const l of lines) {
    const m = l.match(/\bat\b.*?\(?([^\s()]+):(\d+):\d+\)?\s*$/) ?? l.match(/^::error file=([^,]*),line=(\d+)/)
    if (m?.[1].endsWith(file)) return Number(m[2])
  }
  return undefined
}

function bun(lines: string[]): Failure[] {
  const out: Failure[] = []
  const seen = new Set<string>()
  let group = ''
  let pending: string[] = []
  for (const raw of lines) {
    const g = raw.match(BUN_GROUP) ?? raw.match(BUN_HEADER)
    if (g) {
      group = g[1]
      pending = []
      continue
    }
    if (raw.startsWith('::endgroup::')) {
      group = ''
      continue
    }
    if (!group) continue
    const f = raw.match(/^\(fail\)\s+(.*?)(?:\s+\[[\d.]+m?s\])?\s*$/)
    if (f) {
      const line = frameLine(pending, group)
      const failure: Failure = {
        runner: 'bun',
        dir: '',
        path: BUN_ROOT + group,
        ...(line === undefined ? {} : { line }),
        name: f[1],
        firstError: pending.map((l) => l.trim()).find((l) => /^error:/.test(l)) ?? firstLine(pending),
        error: cap(pending.join('\n').trim()),
      }
      const k = failureKey(failure)
      if (!seen.has(k)) {
        seen.add(k)
        out.push(failure)
      }
      pending = []
      continue
    }
    if (raw.startsWith('(pass)') || raw.startsWith('(skip)') || raw.startsWith('(todo)')) {
      pending = []
      continue
    }
    pending.push(raw)
  }
  return out
}

// the project is a bare word, or |word| as Vitest 5 prints it (seen in a gate's log)
const VT_FAIL = /^\s*FAIL\s+(?:\|?([\w@/.-]+)\|?\s+)?([\w@/.-]+\.(?:test|spec)\.[cm]?[jt]sx?)\s+>\s+(.+?)\s*$/

// a file that failed to load: "FAIL  [project] <file> [ <file> ]", no test named
const VT_FILE = /^\s*FAIL\s+(?:\|?([\w@/.-]+)\|?\s+)?([\w@/.-]+\.(?:test|spec)\.[cm]?[jt]sx?)\s+\[ .* \]\s*$/

function vitest(lines: string[]): Failure[] {
  const out: Failure[] = []
  const seen = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const file = lines[i].match(VT_FILE)
    const m = file ? [file[0], file[1], file[2], '(the file failed to load)'] : lines[i].match(VT_FAIL)
    if (!m) continue
    const [, project, path, name] = m
    const body: string[] = []
    for (
      let j = i + 1;
      j < lines.length && !VT_FAIL.test(lines[j]) && !VT_FILE.test(lines[j]) && !/^\s*⎯{3,}/.test(lines[j]);
      j++
    )
      body.push(lines[j])
    const at = body
      .map((l) => l.match(/^\s*❯\s+\S*?([\w.-]+\.(?:test|spec)\.[cm]?[jt]sx?):(\d+):\d+/))
      .find((x) => x && path.endsWith(x[1]))
    const f: Failure = {
      runner: 'vitest',
      dir: '',
      path,
      ...(at ? { line: Number(at[2]) } : {}),
      ...(project ? { project } : {}),
      name,
      firstError: firstLine(body),
      error: cap(body.join('\n').trim()),
    }
    const k = failureKey(f)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(f)
  }
  return out
}

function swift(lines: string[]): Failure[] {
  const issue = new Map<string, { path: string; line: number; text: string }>()
  const failed: string[] = []
  for (const l of lines) {
    const i = l.match(/^✘ Test (\S+) recorded an issue .*? at (\S+\.swift):(\d+):\d+: (.*)$/)
    if (i && !issue.has(i[1])) issue.set(i[1], { path: i[2], line: Number(i[3]), text: i[4] })
    const f = l.match(/^✘ Test (\S+?)(?: with \d+ test cases?)? failed after /)
    if (f && !/^(run|case)$/.test(f[1]) && !failed.includes(f[1])) failed.push(f[1])
  }
  return failed.map((name) => {
    const x = issue.get(name)
    return {
      runner: 'swift',
      dir: '',
      path: x?.path ?? '',
      ...(x ? { line: x.line } : {}),
      name,
      firstError: x?.text ?? '',
      error: x?.text ?? '',
    }
  })
}

/** Every failing test the log names, once each, in the order the runners print them: Playwright, bun, Vitest, then Swift. */
export function parseFailures(log: string): Failure[] {
  const lines = log.replace(ANSI, '').split('\n')
  return [...playwright(lines), ...bun(lines), ...vitest(lines), ...swift(lines)]
}

export const plain = (log: string) => log.replace(ANSI, '')
/** Whether this is a scripts/gate.sh log: its own "gate: ..." lines (a step, the factor, the verdict) at the start of a line. */
export const looksLikeGate = (log: string): boolean =>
  /^gate: (?:time factor \d|typecheck \.\.\.|tests \(.*\) \.\.\.|passed$|REFUSED: )/m.test(plain(log))
/** The commit the gate ran on, as its "recorded for CI: <step> at <sha7>" line says (written after the whole bridge suite passed); nothing if it never got there. */
export const gateSha = (log: string): string | undefined =>
  plain(log).match(/^gate: recorded for CI: \S+ at ([0-9a-f]{7}) /m)?.[1]
/** What the gate refused on ("tests (vitest related) failed (above)"), nothing for a gate that passed. */
export const gateRefusal = (log: string): string | undefined => plain(log).match(/^gate: REFUSED: (.+)$/m)?.[1]
