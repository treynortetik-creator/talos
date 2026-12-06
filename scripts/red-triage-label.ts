// scripts/red-triage-label.ts: what a failure is, from how it behaved when rerun, and the plain-words report (scripts/red-triage.ts).
// Pure: no files, no processes. The one table of error patterns is PATTERNS; the rules that use it are in judge.
import type { Failure } from './red-triage-parse.ts'

export type Label = 'TEST' | 'RUNNER' | 'APP-likely' | 'NO-REPRO' | 'UNKNOWN'
export interface RunResult {
  /** pass: the failing test passed; fail: it failed again; none: no verdict (nothing ran, or it was stopped at the limit) */
  outcome: 'pass' | 'fail' | 'none'
  firstError?: string
  error?: string
  timedOut?: boolean
}
export interface Evidence {
  alone: RunResult[]
  loaded: RunResult[]
  /** why no rerun was made, when none was */
  skipped?: string
}
export interface Verdict {
  label: Label
  why: string
}

export interface Pattern {
  kind: 'RUNNER' | 'TEST'
  re: RegExp
  why: string
}
/**
 * Every pattern, in one table. RUNNER: the machine or its tooling, not the code (the error would be the same for a test that is right
 * and an app that works). TEST: the test's own teardown or order, which no app change explains. Add a row here, never a second list.
 * A plain assertion, or a timeout on its own, matches nothing: those are what the reruns decide.
 */
export const PATTERNS: Pattern[] = [
  {
    kind: 'RUNNER',
    re: /EADDRINUSE|address already in use|port \d+ is already (?:in use|used)/i,
    why: 'port in use (a port was already taken)',
  },
  {
    kind: 'RUNNER',
    re: /Executable doesn't exist|Host system is missing dependencies|browserType\.launch|playwright install/i,
    why: 'the browser is not installed or cannot start',
  },
  { kind: 'RUNNER', re: /ENOSPC|No space left on device/i, why: 'the disk is full' },
  { kind: 'RUNNER', re: /heap out of memory|ENOMEM|Cannot allocate memory/i, why: 'the machine ran out of memory' },
  {
    kind: 'RUNNER',
    re: /ERR_UNEXPECTED_PROXY_AUTH|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/i,
    why: 'a proxy got in the way of localhost',
  },
  {
    kind: 'RUNNER',
    re: /Timed out waiting \d+ms from config\.webServer|Process from config\.webServer was not able to start/i,
    why: 'the web server did not start before the test began',
  },
  {
    kind: 'RUNNER',
    re: /CoreSimulator|Unable to boot device|simctl|xcodebuild: error|Failed to launch the simulator/i,
    why: 'the simulator or Xcode failed',
  },
  { kind: 'RUNNER', re: /EMFILE|too many open files/i, why: 'the machine ran out of open files' },
  {
    kind: 'RUNNER',
    re: /spawn \S* ?EAGAIN|fork failed|Resource temporarily unavailable|forkpty/i,
    why: 'the machine ran out of processes',
  },
  {
    kind: 'RUNNER',
    re: /Page crashed|Browser closed unexpectedly|browser has crashed|SIGSEGV/i,
    why: 'the browser crashed',
  },
  {
    kind: 'RUNNER',
    re: /Target crashed|Failed to launch the browser process|Process failed to launch/i,
    why: 'the browser crashed',
  },
  {
    // the same words come up when a test closes its own page, so only with the browser process's own end beside them
    kind: 'RUNNER',
    re: /(?:Target page, context or browser has been closed|Browser closed|Pipe has been closed)[\s\S]{0,800}?signal=SIG(?:KILL|SEGV|ABRT|BUS|ILL)/i,
    why: 'the browser crashed',
  },
  { kind: 'RUNNER', re: /did not die after SIGKILL/i, why: 'a process would not die after SIGKILL' },
  { kind: 'RUNNER', re: /ENOTFOUND|EAI_AGAIN/i, why: 'the network name lookup failed' },
  { kind: 'TEST', re: /has been disposed|Request context disposed/i, why: 'a response was used after its test ended' },
  {
    kind: 'TEST',
    re: /Cannot log after tests are done|after the test (?:has )?(?:ended|finished)/i,
    why: 'something ran after the test ended',
  },
]

/** Playwright's and bun's quoted source (`  68 |   expect(...)`, `> 68 | ...`, the `^` under it): code, not an error, whatever words it holds. */
const CODE_FRAME = /^\s*(?:>\s*)?\d+\s*\|.*$|^\s*\|?\s*\^+\s*$/

/**
 * The first pattern that matches the error lines of `text` (its quoted code left out), a RUNNER one before any TEST one: an environment
 * error says nothing about the test.
 */
export function matchPattern(text: string): Pattern | undefined {
  const lines = text
    .split('\n')
    .filter((l) => !CODE_FRAME.test(l))
    .join('\n')
  return (
    PATTERNS.find((p) => p.kind === 'RUNNER' && p.re.test(lines)) ??
    PATTERNS.find((p) => p.kind === 'TEST' && p.re.test(lines))
  )
}

const count = (rs: RunResult[], o: RunResult['outcome']) => rs.filter((r) => r.outcome === o).length
const firstHit = (texts: string[]): Pattern | undefined => {
  const hits = texts.map((t) => matchPattern(t)).filter((p): p is Pattern => p !== undefined)
  return hits.find((p) => p.kind === 'RUNNER') ?? hits[0]
}
const failedText = (rs: RunResult[]) => rs.filter((r) => r.outcome === 'fail').map((r) => r.error ?? r.firstError ?? '')

/**
 * What the failure is. The reruns decide; an error pattern only counts where a rerun does not settle it:
 *  1. no rerun was made: a pattern in the CI log's error, else UNKNOWN (with the reason)
 *  2. no alone rerun gave a result: RUNNER when the output is an environment error (no test ran), else UNKNOWN (hung alone, or no result)
 *  3. it failed in every alone run that gave a result: APP-likely, whatever its error says (a matching pattern is added as a thing to read)
 *  4. it failed in some alone runs: RUNNER or TEST by a pattern in the log or an alone failure, else TEST (flaky alone)
 *  5. it passed alone: a pattern in the CI log's error says what it was (RUNNER or TEST); else TEST if it failed under load; else NO-REPRO
 * An error seen only in a run under load is the load's, and decides nothing.
 */
export function judge(f: Failure, e: Evidence): Verdict {
  const logHit = firstHit([f.error || f.firstError])
  const all = [...e.alone, ...e.loaded]
  if (all.length === 0) {
    if (logHit) return { label: logHit.kind, why: `from the log's error text, with no rerun: ${logHit.why}` }
    return { label: 'UNKNOWN', why: e.skipped ?? 'not rerun' }
  }
  const alone = e.alone.filter((r) => r.outcome !== 'none')
  if (alone.length === 0) {
    const hit = firstHit(e.alone.map((r) => r.error ?? ''))
    if (hit?.kind === 'RUNNER') return { label: 'RUNNER', why: `no test ran alone: ${hit.why}` }
    const hung = e.alone.filter((r) => r.timedOut).length
    if (hung > 0)
      return {
        label: 'UNKNOWN',
        why: `hung alone ${hung} of ${e.alone.length}: stopped at the time limit with no result`,
      }
    if (e.alone.length === 0) return { label: 'UNKNOWN', why: e.skipped ?? 'no alone rerun was made' }
    return {
      label: 'UNKNOWN',
      why: `the alone reruns gave no result (${(e.alone[0].error ?? '').split('\n')[0].trim() || 'no output'})`,
    }
  }
  const aloneFail = count(alone, 'fail')
  if (aloneFail === alone.length) {
    const said =
      alone.length === e.alone.length
        ? `it fails alone every time (${aloneFail} of ${e.alone.length} runs)`
        : `it fails in every alone run that gave a result (${aloneFail} of ${e.alone.length} runs)`
    const hit = firstHit(failedText(alone))
    return { label: 'APP-likely', why: hit ? `${said}; its error also matches "${hit.why}", read the error` : said }
  }
  if (aloneFail > 0) {
    const hit = firstHit([f.error || f.firstError, ...failedText(alone)])
    if (hit) return { label: hit.kind, why: `flaky alone (${aloneFail} of ${alone.length} failed): ${hit.why}` }
    return {
      label: 'TEST',
      why: `flaky alone: it failed ${aloneFail} of ${alone.length} runs with nothing else running`,
    }
  }
  if (logHit) return { label: logHit.kind, why: `it passes alone; the CI run's error: ${logHit.why}` }
  if (count(e.loaded, 'fail') > 0) return { label: 'TEST', why: 'passes alone, fails under load' }
  const ranLoaded = e.loaded.filter((r) => r.outcome !== 'none').length
  const load = ranLoaded > 0 ? `${ranLoaded} under load` : 'no load run'
  const hung = all.filter((r) => r.timedOut).length
  if (hung > 0)
    return {
      label: 'NO-REPRO',
      why: `it passed in every rerun that finished (${alone.length} of ${e.alone.length} alone, ${load}); ${hung} ${hung === 1 ? 'rerun' : 'reruns'} hung at the time limit with no result, so look at the hangs`,
    }
  return { label: 'NO-REPRO', why: `it passed in every rerun (${e.alone.length} alone, ${load})` }
}

export interface ReportItem {
  failure: Failure
  evidence: Evidence
  verdict: Verdict
}
export interface ReportInput {
  sha7: string
  job: string
  /** reruns of each file, alone and again under load */
  runs: number
  /** the CPU burners of the load */
  burners: number
  items: ReportItem[]
  notes: string[]
  /** the NOT RUN lines the job wrote (read from its .notrun file) */
  notrun: string[]
}

const cut = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}
const ORDER: Label[] = ['RUNNER', 'TEST', 'APP-likely', 'NO-REPRO', 'UNKNOWN']
const where = (f: Failure) => (f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : '(no file named)')
const tally = (name: string, rs: RunResult[]) => {
  const none = count(rs, 'none')
  return `${name} ${count(rs, 'pass')} of ${rs.length} passed${none ? ` (${none} gave no result)` : ''}`
}

/** The plain-words report. Its first line is the summary a watcher passes on; the rest is the evidence. */
export function formatReport(r: ReportInput): string {
  const n = r.items.length
  const by = ORDER.map((l) => [l, r.items.filter((i) => i.verdict.label === l).length] as const).filter(
    ([, c]) => c > 0,
  )
  const head = `red-triage ${r.sha7} ${r.job}: `
  const out: string[] = [
    n === 0
      ? `${head}no failing test is named in the log`
      : `${head}${n} failing test${n === 1 ? '' : 's'}: ${by.map(([l, c]) => `${c} ${l}`).join(', ')}`,
  ]
  const reran = r.items.some((i) => i.evidence.alone.length + i.evidence.loaded.length > 0)
  out.push(
    reran
      ? `Reran each failing file alone ${r.runs} times, then ${r.runs} times under load (${r.burners} CPU burners), in a throwaway checkout of ${r.sha7}.`
      : 'No rerun was made.',
  )
  for (const note of r.notes) out.push(note)
  out.push(
    'Nothing was flipped: no status, green or red stamp, flake row or job verdict was written; this only reads and reruns.',
  )
  if (n === 0)
    out.push('The job may have failed before or outside its tests (setup, a timeout, a step of its own): read the log.')
  r.items.forEach((i, k) => {
    const f = i.failure
    out.push('', `${k + 1}. ${where(f)}${f.project ? ` [${f.project}]` : ''} ${cut(f.name, 120)}`)
    out.push(`   ${i.verdict.label}: ${i.verdict.why}`)
    if (i.evidence.alone.length + i.evidence.loaded.length > 0) {
      out.push(`   ${tally('alone', i.evidence.alone)}; ${tally('under load', i.evidence.loaded)}`)
    }
    out.push(`   first error: ${cut(f.firstError || '(the log names none)', 200)}`)
    const again = [...i.evidence.alone, ...i.evidence.loaded].find(
      (x) => x.outcome === 'fail' && x.firstError && x.firstError !== f.firstError,
    )
    if (again?.firstError) out.push(`   a rerun said: ${cut(again.firstError, 200)}`)
  })
  if (r.notrun.length > 0)
    out.push('', `The job also left suites out (its .notrun file):`, ...r.notrun.map((l) => `  ${cut(l, 200)}`))
  return `${out.join('\n')}\n`
}
