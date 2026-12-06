// scripts/red-triage.ts: when a local-ci job goes red, read its log, rerun the failing test files alone and under load in a throwaway
// checkout, label each failure TEST / RUNNER / APP-likely and say so. Fake logs and a fake rerun command: nothing real is rerun, no
// lock is taken, nothing is posted. The report is read-only: the one file it may write is a message in alerts/.
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { killPid } from '../packages/testkit/src/pid-guard.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { BUN_PLAIN, GATE_REAL, gateLog, PW_E2E_FAIL, PW_ENDED, PW_TIMEOUT, VITEST_FAIL } from './red-triage-fixtures.ts'
import { type Evidence, formatReport, judge, matchPattern, PATTERNS, type RunResult } from './red-triage-label.ts'
import { type Failure, gateRefusal, gateSha, looksLikeGate, parseFailures } from './red-triage-parse.ts'
import {
  burnCores,
  ciWorkers,
  groupFiles,
  judgeRun,
  rerunAll,
  rerunCommand,
  resolveDirs,
  runGroup,
} from './red-triage-run.ts'

const here = dirname(fileURLToPath(import.meta.url))
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) {
    try {
      for (const p of readFileSync(join(d, 'burn.pids'), 'utf8').split('\n').filter(Boolean))
        killPid(Number(p), 'SIGKILL')
    } catch {
      // none left
    }
    rmSync(d, { recursive: true, force: true })
  }
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}

const ESC = String.fromCharCode(27)
const WT = '/cache/wt/talos-ci-d0e8b32.A74k'

const PLAYWRIGHT = `
::group::@talos-app/web@0.0.0 : test:e2e apps/web

> @talos-app/web@0.0.0 test:e2e ${WT}/apps/web
> playwright test --pass-with-no-tests

Running 3 tests using 2 workers

  ✓    4 [iphone] › test/agent-config/agent-recover.spec.ts:38:1 › failed state: stays tappable (852ms)
  ${ESC}[31m✘${ESC}[39m   899 [iphone] › test/terminal/remote-typing.spec.ts:108:1 › Open sends one signed open; axe clean (4.2s)
  ✘  900 [pixel] › test/terminal/remote-typing.spec.ts:108:1 › Open sends one signed open; axe clean (3.0s)


  1) [iphone] › test/terminal/remote-typing.spec.ts:108:1 › Open sends one signed open; axe clean

    Error: expect(received).toEqual(expected) // deep equality

    - Expected  - 1
    + Received  + 3

    - Array []
    + Array [
    +   "GET http://127.0.0.1:4873/brand/mascot/talos-worried.png: apiResponse.body: Response has been disposed",
    + ]

    > 68 |   expect(proxyFailures.splice(0)).toEqual([])
        at ${WT}/apps/web/test/terminal/remote-typing.spec.ts:68:35

  2) [pixel] › test/terminal/remote-typing.spec.ts:108:1 › Open sends one signed open; axe clean

    Test timeout of 30000ms exceeded.

  2 failed
    [iphone] › test/terminal/remote-typing.spec.ts:108:1 › Open sends one signed open; axe clean
    [pixel] › test/terminal/remote-typing.spec.ts:108:1 › Open sends one signed open; axe clean
  530 skipped
  3262 passed (8.5m)
`

const PLAYWRIGHT_E2E = `
> @talos-app/e2e@0.0.0 test:e2e ${WT}/e2e
> playwright test --pass-with-no-tests

  ✘   16 tests/09-security-surface.spec.ts:52:1 › default-deny: every route refuses an anonymous caller (230ms)

  1) tests/09-security-surface.spec.ts:52:1 › default-deny: every route refuses an anonymous caller

    Error: listen EADDRINUSE: address already in use 127.0.0.1:4891

  1 failed
`

const BUN = `
test/schedules/tools.test.ts: exit 1
bun test v1.3.11 (af24e281)

::group::test/schedules/tools.test.ts:
65 |       ...CONFIG_BRIDGE_TOOLS,
70 |     expect(names.length).toBe(
                              ^
error: expect(received).toBe(expected)

Expected: 21
Received: 22

      at <anonymous> (${WT}/apps/bridge/test/schedules/tools.test.ts:70:26)

::error file=../../x/tools.test.ts,line=70,col=26,title=error: expect(received).toBe(expected)::Expected: 21%0AReceived: 22
(fail) registration > the four schedule tools are registered [1399.30ms]
(pass) registration > the instructions carry the Schedules paragraph (S6.2)

::endgroup::
test/schedules/tools.test.ts: failed again on retry: exit 1
::group::test/schedules/tools.test.ts:
error: expect(received).toBe(expected)
      at <anonymous> (${WT}/apps/bridge/test/schedules/tools.test.ts:70:26)
(fail) registration > the four schedule tools are registered [952.85ms]
::endgroup::
`

const VITEST = `
 ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL   scripts  kit-tests.test.ts > kit test scripts > test-default-agent.sh
AssertionError:   PASS  render-default.py renders with no interview
  FAIL  self-test.sh failed:   FAIL  a hostile source wrote through .upgradeignore: (exit 2)
 ❯ scripts/kit-tests.test.ts:45:5
`

const SWIFT = `
✘ Test moreCleanExitsThanTheCap(kind:) recorded an issue with 1 argument kind → .tmux at MainResilienceTests.swift:326:5: Expectation failed: r.starts.count == 3
↳ two clean exits restart: 4
✘ Test moreCleanExitsThanTheCap(kind:) with 2 test cases failed after 18.915 seconds with 2 issues.
✔ Test other() passed after 1 seconds.
`

describe('parseFailures', () => {
  const pw = parseFailures(PLAYWRIGHT)
  it('names each failing Playwright test with its project, package folder, file, line and first error', () => {
    expect(pw).toHaveLength(2)
    expect(pw[0]).toMatchObject({
      runner: 'playwright',
      project: 'iphone',
      dir: 'apps/web',
      path: 'apps/web/test/terminal/remote-typing.spec.ts',
      line: 108,
      name: 'Open sends one signed open; axe clean',
      firstError: 'Error: expect(received).toEqual(expected) // deep equality',
    })
    expect(pw[1]).toMatchObject({ project: 'pixel', firstError: 'Test timeout of 30000ms exceeded.' })
  })
  it('keeps the whole error block, so a pattern deep in it is seen', () => {
    expect(pw[0].error).toContain('Response has been disposed')
  })
  it('reads a project-less package (the e2e one) and its folder', () => {
    const f = parseFailures(PLAYWRIGHT_E2E)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ dir: 'e2e', path: 'e2e/tests/09-security-surface.spec.ts', line: 52 })
    expect(f[0].project).toBeUndefined()
    expect(f[0].firstError).toContain('EADDRINUSE')
  })
  it('a test that failed once and again on a retry is one failure', () => {
    const log = `${PLAYWRIGHT_E2E}\n  ✘   17 tests/09-security-surface.spec.ts:52:1 › default-deny: every route refuses an anonymous caller (retry #1) (931ms)\n`
    expect(parseFailures(log)).toHaveLength(1)
  })
  it('bun: a failed test is named once, under its file, with the line from the error and the first error line', () => {
    const f = parseFailures(BUN)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({
      runner: 'bun',
      path: 'apps/bridge/test/schedules/tools.test.ts',
      line: 70,
      name: 'registration > the four schedule tools are registered',
      firstError: 'error: expect(received).toBe(expected)',
    })
  })
  it("vitest: a FAIL line with a file, not a test's own printed FAIL, and the line of its first frame", () => {
    const f = parseFailures(VITEST)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({
      runner: 'vitest',
      project: 'scripts',
      path: 'kit-tests.test.ts',
      name: 'kit test scripts > test-default-agent.sh',
    })
    expect(f[0].firstError).toMatch(/^AssertionError/)
  })
  it("bun with no ::group:: lines (a plain `bun test` rerun): the file is the runner's own header, the line is the test file's own frame", () => {
    const f = parseFailures(BUN_PLAIN)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({
      runner: 'bun',
      path: 'apps/bridge/test/tools.test.ts',
      line: 2, // the helper's frame (helpers.ts:167) is not the test's line
      name: 'registration > the four tools',
      firstError: 'error: expect(received).toBe(expected)',
    })
  })
  it('bun: an ::error line that names a helper file does not give the test its line', () => {
    const log = `::group::test/a.test.ts:
error: boom
      at <anonymous> (/wt/apps/bridge/test/helpers.ts:167:9)
      at <anonymous> (/wt/apps/bridge/test/a.test.ts:12:3)
::error file=../../wt/apps/bridge/test/helpers.ts,line=167,col=9,title=error: boom::boom
(fail) a > b [3ms]
::endgroup::
`
    expect(parseFailures(log)[0].line).toBe(12)
  })
  it('vitest: a file that failed to load (FAIL path [ path ]) is a failure of the file', () => {
    const f = parseFailures(' FAIL   scripts  broken.test.ts [ broken.test.ts ]\nError: Cannot find module x\n')
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({
      runner: 'vitest',
      project: 'scripts',
      path: 'broken.test.ts',
      name: '(the file failed to load)',
    })
    expect(f[0].firstError).toBe('Error: Cannot find module x')
  })
  it('swift: the test that failed, with the file and line of its first issue', () => {
    const f = parseFailures(SWIFT)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ runner: 'swift', path: 'MainResilienceTests.swift', line: 326 })
    expect(f[0].name).toBe('moreCleanExitsThanTheCap(kind:)')
    expect(f[0].firstError).toContain('Expectation failed')
  })
  it('a green log, and an empty one, name nothing', () => {
    expect(parseFailures('')).toEqual([])
    expect(parseFailures('  ✓  1 [iphone] › test/a.spec.ts:1:1 › fine (1s)\n  1 passed\n')).toEqual([])
  })
})

describe('the pattern table', () => {
  it('has one row per pattern, each saying what it is and why', () => {
    for (const p of PATTERNS) {
      expect(['RUNNER', 'TEST']).toContain(p.kind)
      expect(p.why.length).toBeGreaterThan(5)
    }
  })
  it.each([
    ['listen EADDRINUSE: address already in use 127.0.0.1:4891', 'port in use'],
    ["browserType.launch: Executable doesn't exist at /x/chromium", 'browser'],
    ['Host system is missing dependencies to run browsers', 'browser'],
    ['ENOSPC: no space left on device, write', 'disk'],
    ['JavaScript heap out of memory', 'memory'],
    ['page.goto: net::ERR_UNEXPECTED_PROXY_AUTH at http://127.0.0.1/', 'proxy'],
    ['Error: Timed out waiting 120000ms from config.webServer.', 'before'],
    ['Unable to boot device in current state: Booted (CoreSimulator)', 'simulator'],
    ['spawn EMFILE', 'files'],
    ['Error: spawn EAGAIN', 'process'],
    ['Page crashed', 'crash'],
    ['test/x.test.ts: did not die after SIGKILL', 'kill'],
  ])('%s is the runner', (text, word) => {
    const m = matchPattern(text)
    expect(m?.kind).toBe('RUNNER')
    expect(m?.why.toLowerCase()).toContain(word)
  })
  it.each([
    'apiResponse.body: Response has been disposed',
    'Cannot log after tests are done',
    'Request context disposed.',
  ])('%s points at the test (a teardown)', (text) => {
    expect(matchPattern(text)?.kind).toBe('TEST')
  })
  it('an ordinary assertion matches nothing, and the runner wins over the test when both match', () => {
    expect(matchPattern('Expected: 21\nReceived: 22')).toBeUndefined()
    expect(matchPattern('Response has been disposed\nlisten EADDRINUSE: address already in use :::4891')?.kind).toBe(
      'RUNNER',
    )
  })
})

const pass = (): RunResult => ({ outcome: 'pass' })
const fail = (e = 'Error: expect(received).toBe(expected)'): RunResult => ({ outcome: 'fail', firstError: e, error: e })
const none = (timedOut = false, e = ''): RunResult => ({ outcome: 'none', timedOut, error: e })
const many = (n: number, r: () => RunResult) => Array.from({ length: n }, r)
const F: Failure = {
  runner: 'playwright',
  dir: 'apps/web',
  path: 'apps/web/test/a.spec.ts',
  line: 3,
  project: 'iphone',
  name: 'does a thing',
  firstError: 'Error: expect(received).toBe(expected)',
  error: 'Error: expect(received).toBe(expected)\nExpected: 1\nReceived: 2',
}
const ev = (alone: RunResult[], loaded: RunResult[], skipped?: string): Evidence => ({ alone, loaded, skipped })

describe("pattern matching reads error lines, not Playwright's own words or quoted code", () => {
  it('Playwright\'s "Test ended." (printed after every cut-short test) is no teardown pattern', () => {
    expect(matchPattern('Error: locator.click: Test ended.\nCall log:\n  - Test ended.')).toBeUndefined()
    expect(parseFailures(PW_ENDED)[0].error).toContain('- Test ended.')
    expect(matchPattern(parseFailures(PW_ENDED)[0].error)).toBeUndefined()
  })
  it('a code frame quoting a pattern is not an error: only the error lines count', () => {
    const block = [
      'Error: expect(received).toBe(expected)',
      '',
      '  66 |   // JavaScript heap out of memory is what the app must show',
      '> 67 |   expect(await page.title()).toBe("EADDRINUSE: address already in use")',
      '     |                              ^',
    ].join('\n')
    expect(matchPattern(block)).toBeUndefined()
  })
})

describe('judge: the label rules', () => {
  it('passes alone, fails under load: TEST', () => {
    const v = judge(F, ev(many(5, pass), [fail(), fail(), pass(), pass(), pass()]))
    expect(v.label).toBe('TEST')
    expect(v.why).toMatch(/passes alone/i)
  })
  it('fails alone every time: APP-likely', () => {
    expect(judge(F, ev(many(5, fail), many(5, fail))).label).toBe('APP-likely')
  })
  it('fails alone some of the time: TEST, said as flaky alone', () => {
    const v = judge(F, ev([fail(), pass(), pass(), pass(), pass()], many(5, pass)))
    expect(v.label).toBe('TEST')
    expect(v.why).toMatch(/flaky alone/i)
  })
  it('passes everywhere: NO-REPRO, never a guess', () => {
    expect(judge(F, ev(many(5, pass), many(5, pass))).label).toBe('NO-REPRO')
  })
  it('a test that fails alone every time is APP-likely, whatever its error matches', () => {
    for (const e of [
      'listen EADDRINUSE: address already in use :::4891',
      'JavaScript heap out of memory',
      'Page crashed',
      'apiResponse.body: Response has been disposed',
    ]) {
      const f = { ...F, error: e, firstError: e }
      const v = judge(
        f,
        ev(
          many(5, () => fail(e)),
          many(5, () => fail(e)),
        ),
      )
      expect(v.label).toBe('APP-likely')
      expect(v.why).toMatch(/alone/i)
    }
  })
  it('a real Playwright timeout, and one with Playwright\'s own "Test ended" call log, failing alone 5 of 5 are APP-likely', () => {
    for (const log of [PW_TIMEOUT, PW_ENDED]) {
      const [f] = parseFailures(log)
      expect(f).toBeDefined()
      const again = () => fail(f.firstError)
      const r = () => ({ outcome: 'fail', firstError: f.firstError, error: f.error }) as RunResult
      expect(judge(f, ev(many(5, r), many(5, r))).label).toBe('APP-likely')
      expect(again().outcome).toBe('fail')
    }
  })
  it('the matched pattern is said beside APP-likely, as something to read, never as the label', () => {
    const e = 'listen EADDRINUSE: address already in use :::4891'
    const v = judge(
      { ...F, error: e },
      ev(
        many(5, () => fail(e)),
        many(5, () => fail(e)),
      ),
    )
    expect(v.why).toMatch(/also matches/i)
    expect(v.why).toMatch(/port in use/i)
  })
  it('an environment error in some alone runs (it also passes alone): RUNNER', () => {
    expect(judge(F, ev([fail('spawn EMFILE'), pass(), pass(), pass(), pass()], many(5, pass))).label).toBe('RUNNER')
  })
  it('an environment error in the CI log, with every rerun passing alone: RUNNER; a teardown one: TEST', () => {
    const run = { ...F, error: 'listen EADDRINUSE: address already in use :::4891', firstError: 'listen EADDRINUSE' }
    expect(judge(run, ev(many(5, pass), many(5, pass))).label).toBe('RUNNER')
    const td = { ...F, error: 'apiResponse.body: Response has been disposed' }
    expect(judge(td, ev(many(5, pass), many(5, pass))).label).toBe('TEST')
  })
  it('an error seen only under load is the load, never a RUNNER: it passes alone, so TEST', () => {
    const v = judge(F, ev(many(5, pass), [fail('spawn EMFILE'), fail('Page crashed'), pass(), pass(), pass()]))
    expect(v.label).toBe('TEST')
    expect(v.why).toMatch(/under load/)
  })
  it('a rerun hung at the limit every alone time is UNKNOWN, said as hung, never RUNNER', () => {
    const v = judge(
      F,
      ev(
        many(5, () => none(true)),
        many(5, () => none(true)),
      ),
    )
    expect(v.label).toBe('UNKNOWN')
    expect(v.why).toMatch(/hung alone 5 of 5/)
  })
  it('no test ran alone and the output is an environment error: RUNNER; any other no-verdict is UNKNOWN', () => {
    const web = 'Error: Timed out waiting 120000ms from config.webServer.'
    expect(
      judge(
        F,
        ev(
          many(5, () => none(false, web)),
          [],
        ),
      ).label,
    ).toBe('RUNNER')
    expect(
      judge(
        F,
        ev(
          many(5, () => none(false, 'No test files found')),
          [],
        ),
      ).label,
    ).toBe('UNKNOWN')
  })
  it('only 1 of 5 alone runs gave a result: it does not say "every time"', () => {
    const v = judge(F, ev([fail(), none(false, 'x'), none(false, 'x'), none(false, 'x'), none(false, 'x')], []))
    expect(v.label).toBe('APP-likely')
    expect(v.why).not.toMatch(/every time/)
    expect(v.why).toMatch(/1 of 5/)
  })
  it('some alone reruns hung and the rest passed: NO-REPRO, and it says the hangs', () => {
    const v = judge(F, ev([pass(), pass(), none(true), pass(), none(true)], many(5, pass)))
    expect(v.label).toBe('NO-REPRO')
    expect(v.why).toMatch(/2 reruns hung/)
  })
  it('NO-REPRO says what was rerun: with no loaded runs (a budget cut) it does not claim a load', () => {
    expect(judge(F, ev(many(5, pass), [])).why).not.toMatch(/under load/)
    expect(judge(F, ev(many(5, pass), many(5, pass))).why).toMatch(/5 alone, 5 under load/)
  })
  it('no rerun (swift, --parse-only, a refused lock): UNKNOWN, and it says why', () => {
    const v = judge(F, ev([], [], 'swift is not rerun here'))
    expect(v.label).toBe('UNKNOWN')
    expect(v.why).toContain('swift is not rerun here')
  })
})

describe('formatReport', () => {
  const item = (f: Failure, e: Evidence) => ({ failure: f, evidence: e, verdict: judge(f, e) })
  const base = { sha7: 'd0e8b32', job: 'browser', runs: 5, burners: 16, notes: [] as string[], notrun: [] as string[] }
  it('says the sha, the job, and per failure: file:line, label, counts and the first error', () => {
    const text = formatReport({
      ...base,
      items: [item(F, ev(many(5, pass), [fail(), fail(), pass(), pass(), pass()]))],
    })
    expect(text).toContain('red-triage d0e8b32 browser')
    expect(text).toContain('apps/web/test/a.spec.ts:3')
    expect(text).toContain('TEST')
    expect(text).toMatch(/alone 5 of 5 passed/)
    expect(text).toMatch(/under load 3 of 5 passed/)
    expect(text).toContain('Error: expect(received).toBe(expected)')
    expect(text).toMatch(/nothing was flipped/i)
  })
  it('the first line alone is a summary a watcher can pass on', () => {
    const text = formatReport({ ...base, items: [item(F, ev(many(5, fail), many(5, fail)))] })
    expect(text.split('\n')[0]).toBe('red-triage d0e8b32 browser: 1 failing test: 1 APP-likely')
  })
  it('a log that names no failing test says so, and lists the NOT RUN lines', () => {
    const text = formatReport({ ...base, items: [], notrun: ['NOT RUN: browser (setup failed)'] })
    expect(text).toMatch(/no failing test is named/i)
    expect(text).toContain('NOT RUN: browser (setup failed)')
  })
  it('long names and errors are cut to one line', () => {
    const long = { ...F, name: 'x'.repeat(400), firstError: 'e'.repeat(900) }
    const text = formatReport({ ...base, items: [item(long, ev(many(5, fail), many(5, fail)))] })
    expect(Math.max(...text.split('\n').map((l) => l.length))).toBeLessThan(320)
  })
})

describe('judgeRun: one rerun of a file, read for one failure', () => {
  const key = F
  it('exit 0 is a pass; the failure named again is a fail with its error', () => {
    expect(judgeRun(key, '  1 passed\n', 0, false).outcome).toBe('pass')
    const out = PLAYWRIGHT.replace(/test\/terminal\/remote-typing/g, 'test/a').replaceAll(
      'Open sends one signed open; axe clean',
      'does a thing',
    )
    const r = judgeRun({ ...F, path: 'apps/web/test/a.spec.ts', line: 108 }, out, 1, false)
    expect(r.outcome).toBe('fail')
    expect(r.firstError).toContain('Error: expect')
  })
  it('a plain bun rerun that failed is a fail, never a pass for want of ::group:: lines', () => {
    const [f] = parseFailures(BUN_PLAIN)
    expect(judgeRun(f, BUN_PLAIN, 1, false).outcome).toBe('fail')
  })
  it('another test of the file failing is not this one failing', () => {
    expect(
      judgeRun(F, '  ✘  1 [iphone] › test/b.spec.ts:1:1 › other (1s)\n  1 failed\n  3 passed (2s)\n', 1, false).outcome,
    ).toBe('pass')
  })
  it('stopped at the limit with no test line, or exit with nothing run: no verdict', () => {
    expect(judgeRun(F, '', 142, true)).toMatchObject({ outcome: 'none', timedOut: true })
    expect(judgeRun(F, 'Error: No tests found\n', 1, false)).toMatchObject({ outcome: 'none', timedOut: false })
  })
})

describe('how the reruns are made', () => {
  it('burners: the whole machine, or two cores less in the owner window (a runner with CI_WORKERS set)', () => {
    expect(burnCores(18, false)).toBe(18)
    expect(burnCores(18, true)).toBe(16)
    expect(burnCores(2, true)).toBe(1)
  })
  it("workers follow CI's own rule: 40% of the cores, at least 2, CI_WORKERS wins", () => {
    expect(ciWorkers(18, undefined)).toBe(7)
    expect(ciWorkers(4, undefined)).toBe(2)
    expect(ciWorkers(18, '5')).toBe(5)
    expect(ciWorkers(18, 'x')).toBe(7)
  })
  it('a Playwright file is found in the package that has it when the log gave no folder', () => {
    const f = { ...F, dir: '', path: 'test/a.spec.ts', project: undefined }
    const [r] = resolveDirs([f], (p) => p === 'e2e/test/a.spec.ts' || p === 'apps/web/test/a.spec.ts')
    expect(r.dir).toBe('apps/web') // the first package of the list that has it
    expect(r.path).toBe('apps/web/test/a.spec.ts')
  })
  it('the command for each runner: Playwright from its package with its projects, bun on one listed file, Vitest on one file', () => {
    const saved: Record<string, string> = {}
    const c = { root: '/co', scratch: '/sc', seq: 3, workers: 7 }
    const w = (p: string, t: string) => {
      saved[p] = t
    }
    const pw = groupFiles([F, { ...F, project: 'pixel', name: 'other' }])
    expect(pw).toHaveLength(1)
    expect(rerunCommand(pw[0], c, w)).toEqual({
      cwd: '/co/apps/web',
      argv: [
        'pnpm',
        'exec',
        'playwright',
        'test',
        'test/a.spec.ts',
        '--workers=7',
        '--project=iphone',
        '--project=pixel',
      ],
    })
    const b = rerunCommand(groupFiles(parseFailures(BUN))[0], { ...c, workers: 1 }, w)
    expect(b.argv.slice(0, 6)).toEqual(['bun', 'run', 'apps/bridge/scripts/test-parallel.ts', '--jobs', '1', '--files'])
    expect(saved['/sc/bun-files-3']).toBe('test/schedules/tools.test.ts\n')
    const v = rerunCommand(groupFiles([{ ...parseFailures(VITEST)[0], path: 'scripts/kit-tests.test.ts' }])[0], c, w)
    expect(v.argv).toEqual([
      'pnpm',
      'exec',
      'vitest',
      'run',
      '--retry=0',
      '--maxWorkers=7',
      '--project=scripts',
      'scripts/kit-tests.test.ts',
    ])
    expect(v.cwd).toBe('/co')
  })
  it('a Vitest file named without its folder gets the one path the checkout knows it by', () => {
    const [v] = parseFailures(VITEST)
    expect(
      resolveDirs(
        [v],
        () => false,
        () => ['scripts/kit-tests.test.ts'],
      )[0].path,
    ).toBe('scripts/kit-tests.test.ts')
    expect(
      resolveDirs(
        [v],
        () => false,
        () => ['a/kit-tests.test.ts', 'b/kit-tests.test.ts'],
      )[0].path,
    ).toBe('kit-tests.test.ts')
  })
  it('rerunAll: the alone runs first, then the loaded; a spent time budget stops new reruns and says so; swift is never rerun', async () => {
    const calls: string[] = []
    let t = 0
    const once = async (g: { path: string }, phase: 'alone' | 'loaded') => {
      calls.push(`${phase} ${g.path}`)
      t += 40_000 // each rerun "takes" 40 s
      return { exit: 0, out: '  1 passed\n', timedOut: false }
    }
    const sw = parseFailures(SWIFT)[0]
    const r = await rerunAll([F, sw], { runs: 3, budget: 100 }, once, () => t)
    expect(calls).toEqual([
      'alone apps/web/test/a.spec.ts',
      'alone apps/web/test/a.spec.ts',
      'alone apps/web/test/a.spec.ts',
    ])
    expect(r.items[0].evidence.alone).toHaveLength(3)
    expect(r.items[0].evidence.loaded).toHaveLength(0)
    expect(r.notes.join(' ')).toMatch(/100 s time budget/)
    expect(r.items[1].verdict.label).toBe('UNKNOWN')
    expect(r.items[1].verdict.why).toMatch(/Swift/)
  })
  it('rerunAll: the setup counts against the budget (since), and after a stop no rerun starts and nothing is judged', async () => {
    let t = 1_000_000
    const calls: string[] = []
    const once = async (_g: { path: string }, phase: 'alone' | 'loaded') => {
      calls.push(phase)
      t += 40_000
      return { exit: 0, out: '  1 passed\n', timedOut: false }
    }
    // the setup took 95 of the 100 s: one rerun may start, the second may not
    const r = await rerunAll([F], { runs: 3, budget: 100, since: t - 95_000 }, once, () => t)
    expect(calls).toEqual(['alone'])
    expect(r.notes.join(' ')).toMatch(/100 s time budget/)
    let stop = false
    calls.length = 0
    const two = async (_g: { path: string }, phase: 'alone' | 'loaded') => {
      calls.push(phase)
      stop = true // the signal comes during the first rerun
      return { exit: 143, out: '', timedOut: false }
    }
    const s = await rerunAll(
      [F],
      { runs: 5, budget: 1800 },
      two,
      () => t,
      undefined,
      () => stop,
    )
    expect(calls).toHaveLength(1)
    expect(s.items).toEqual([])
  })
  it('runGroup stops a command that outlives its limit, children too (exit 142)', async () => {
    const d = tmp('rt-group-')
    const pidFile = join(d, 'child.pid')
    const t0 = Date.now()
    const r = await runGroup(['sh', '-c', `sleep 60 & echo $! > ${pidFile}; wait`], { limit: 1, env: process.env })
    expect(r.timedOut).toBe(true)
    expect(r.exit).toBe(142)
    expect(Date.now() - t0).toBeLessThan(scaled(20_000))
    const pid = Number(readFileSync(pidFile, 'utf8'))
    await new Promise((res) => setTimeout(res, scaled(300)))
    expect(() => process.kill(pid, 0)).toThrow() // the child is gone, not orphaned
  })
})

// ---- the command, end to end, with a fake cache, a fake lock, a fake burn and a fake rerun command ----
const TRIAGE_SCRIPT = join(here, 'red-triage.ts')
function box(logs: Record<string, string>) {
  const d = tmp('rt-cli-')
  const cache = join(d, 'cache')
  mkdirSync(join(cache, 'logs'), { recursive: true })
  for (const [n, t] of Object.entries(logs)) writeFileSync(join(cache, 'logs', n), t)
  // a repo that knows the sha, so `git rev-parse` can resolve it
  const repo = join(d, 'repo')
  mkdirSync(repo)
  const g = (...a: string[]) =>
    spawnSync('git', a, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_AUTHOR_NAME: 'A',
        GIT_AUTHOR_EMAIL: 'a@example.com',
        GIT_COMMITTER_NAME: 'A',
        GIT_COMMITTER_EMAIL: 'a@example.com',
      },
    })
  g('init', '-q')
  writeFileSync(join(repo, 'f'), 'x')
  g('add', '-A')
  g('commit', '-qm', 'one')
  const sha = g('rev-parse', 'HEAD').stdout.trim()
  const lockLog = join(d, 'lock.log')
  const lock = join(d, 'lock.sh')
  writeFileSync(
    lock,
    `#!/usr/bin/env bash
case "$1" in
  held) [ "\${FAKE_HELD:-}" = 1 ] ;;
  run) shift; printf '%s\\n' "$*" >> "${lockLog}"; [ -z "\${FAKE_REFUSE:-}" ] || exit 75
    shift; [ "$1" = -- ] && shift; FAKE_HELD=1 exec "$@" ;;
  *) exit 64 ;;
esac
`,
  )
  const burn = join(d, 'burn.sh')
  writeFileSync(
    burn,
    '#!/usr/bin/env bash\nprintf "burn %s\\n" "$*" >> "$FAKE_BURN_LOG"\necho $$ >> "$FAKE_BURN_PIDS"\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n',
  )
  const plan = join(d, 'plan')
  mkdirSync(plan)
  const runner = join(d, 'runner.sh')
  // <phase>.<n>.out and .rc: the n-th run of that phase; a phase with no more files passes
  writeFileSync(
    runner,
    `#!/usr/bin/env bash
[ "\${FAKE_HELD:-}" = 1 ] || { echo "the rerun ran outside the heavy lock"; exit 99; }
phase="$1"; c="${plan}/$phase.count"; n=$(( $(cat "$c" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$c"
printf '%s\\n' "$*" >> "${plan}/calls"
printf '%s\\n' "\${GATE_STOP_WAIT:-default}" >> "${plan}/stopwait"
[ -f "${plan}/$phase.$n.sleep" ] && sleep "$(cat "${plan}/$phase.$n.sleep")"
[ -f "${plan}/$phase.$n.out" ] && cat "${plan}/$phase.$n.out" || echo "  1 passed (1s)"
[ -f "${plan}/$phase.$n.rc" ] && exit "$(cat "${plan}/$phase.$n.rc")"; exit 0
`,
  )
  for (const f of [lock, burn, runner]) chmodSync(f, 0o755)
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: d,
    TALOS_CI_CACHE: cache,
    RED_TRIAGE_REPO: repo,
    RED_TRIAGE_LOCK: lock,
    RED_TRIAGE_BURN: burn,
    RED_TRIAGE_RUNNER: runner,
    FAKE_BURN_LOG: join(d, 'burn.log'),
    FAKE_BURN_PIDS: join(d, 'burn.pids'),
  }
  const run = (args: string[], extra: Record<string, string> = {}, ms = scaled(50_000)) =>
    spawnSync('node', [TRIAGE_SCRIPT, ...args], { cwd: d, env: { ...env, ...extra }, encoding: 'utf8', timeout: ms })
  const alerts = () =>
    existsSync(join(cache, 'alerts')) ? readdirSync(join(cache, 'alerts')).filter((n) => n.endsWith('.txt')) : []
  const read = (n: string) => readFileSync(join(d, n), 'utf8')
  return { d, cache, sha, plan, lockLog, run, alerts, env, read }
}
const ls = (root: string): string[] => {
  const out: string[] = []
  const walk = (p: string) => {
    for (const n of readdirSync(p, { withFileTypes: true })) {
      if (n.isDirectory()) walk(join(p, n.name))
      else out.push(join(p, n.name).slice(root.length))
    }
  }
  walk(root)
  return out.sort()
}

describe('a gate log (scripts/gate.sh)', () => {
  it('names the failing tests of each step, with the package the step ran in', () => {
    const web = parseFailures(gateLog('web browser specs, Chromium', PW_TIMEOUT))
    expect(web).toHaveLength(1)
    expect(web[0]).toMatchObject({
      runner: 'playwright',
      dir: 'apps/web',
      path: 'apps/web/test/schedules/relay.spec.ts',
      project: 'iphone',
    })
    const e2e = parseFailures(gateLog('e2e specs', PW_E2E_FAIL))
    expect(e2e[0]).toMatchObject({
      runner: 'playwright',
      dir: 'e2e',
      path: 'e2e/tests/09-security-surface.spec.ts',
      line: 52,
    })
    expect(parseFailures(gateLog('every e2e spec', PW_E2E_FAIL))[0].dir).toBe('e2e')
    const bun = parseFailures(gateLog('the whole bridge suite', BUN_PLAIN))
    expect(bun[0]).toMatchObject({
      runner: 'bun',
      path: 'apps/bridge/test/tools.test.ts',
      name: 'registration > the four tools',
    })
    const vt = parseFailures(gateLog('vitest related', VITEST_FAIL))
    expect(vt[0]).toMatchObject({ runner: 'vitest', project: 'scripts', path: 'kit-tests.test.ts' })
  })
  it('a real failing gate log (trimmed): the one Vitest test, its project, file, line and first error, and where the gate refused', () => {
    const f = parseFailures(GATE_REAL)
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({
      runner: 'vitest',
      project: 'scripts',
      path: 'root-install-v1-gate.test.ts',
      line: 60,
      name: 'root install.sh --apply on a kit 1.x folder, with the real gate > the kit self-test passes in the upgraded folder, and the owner files are byte-for-byte as they were',
      firstError: 'AssertionError: PLAN',
    })
    expect(f[0].error).toContain('test-memory-reflex.sh')
    expect(looksLikeGate(GATE_REAL)).toBe(true)
    expect(gateSha(GATE_REAL)).toBeUndefined()
    expect(gateRefusal(GATE_REAL)).toBe('tests (vitest related) failed (above)')
  })
  it("a Playwright step's package does not leak into the next step's", () => {
    const log = `${gateLog('e2e specs', PW_E2E_FAIL)}gate: tests (web browser specs, Chromium) ...\n${PW_TIMEOUT}`
    expect(parseFailures(log).map((f) => f.dir)).toEqual(['e2e', 'apps/web'])
  })
  it('knows a gate log by its own lines, and not a CI job log or an empty one', () => {
    expect(looksLikeGate(gateLog('vitest related', VITEST_FAIL))).toBe(true)
    expect(looksLikeGate('gate: passed\n')).toBe(true)
    expect(looksLikeGate(PLAYWRIGHT)).toBe(false)
    expect(looksLikeGate(BUN)).toBe(false)
    expect(looksLikeGate('')).toBe(false)
    expect(looksLikeGate('a test printed\n  gate: passed\n')).toBe(false)
  })
  it('reads the commit the gate recorded, and where it refused', () => {
    expect(gateSha(gateLog('vitest related', VITEST_FAIL, 'abc1234'))).toBe('abc1234')
    expect(gateSha(gateLog('vitest related', VITEST_FAIL))).toBeUndefined()
    expect(gateRefusal(gateLog('vitest related', VITEST_FAIL))).toBe('tests (vitest related) failed (above)')
    expect(gateRefusal('gate: passed\n')).toBeUndefined()
  })
})

describe('the command', () => {
  it('--parse-only --dry-run: prints the report from the log, reruns nothing, takes no lock, posts nothing', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-browser.log`), PLAYWRIGHT)
    const r = b.run([sha7, 'browser', '--parse-only', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`red-triage ${sha7} browser`)
    expect(r.stdout).toContain('apps/web/test/terminal/remote-typing.spec.ts:108')
    expect(r.stdout).toMatch(/UNKNOWN/)
    expect(r.stdout).toMatch(/not rerun/i)
    expect(existsSync(b.lockLog)).toBe(false)
    expect(b.alerts()).toEqual([])
    expect(existsSync(join(b.plan, 'calls'))).toBe(false)
  })

  it('takes a log path instead of a sha and a job', () => {
    const b = box({})
    const p = join(b.cache, 'logs', `${b.sha.slice(0, 7)}-check.log`)
    writeFileSync(p, BUN)
    const r = b.run(['--log', p, '--parse-only', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`red-triage ${b.sha.slice(0, 7)} check`)
    expect(r.stdout).toContain('apps/bridge/test/schedules/tools.test.ts:70')
  })

  it('reruns each failing file alone and under load, inside the heavy lock, and labels from the counts', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    // alone: pass x2; under load: the test fails the first run, passes the second
    writeFileSync(join(b.plan, 'loaded.1.out'), BUN)
    writeFileSync(join(b.plan, 'loaded.1.rc'), '1')
    const r = b.run([sha7, 'check', '--runs', '2', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/TEST/)
    expect(r.stdout).toMatch(/alone 2 of 2 passed/)
    expect(r.stdout).toMatch(/under load 1 of 2 passed/)
    const lock = readFileSync(b.lockLog, 'utf8')
    expect(lock).toContain('red-triage')
    const calls = readFileSync(join(b.plan, 'calls'), 'utf8').trim().split('\n')
    expect(calls).toHaveLength(4)
    expect(calls.slice(0, 2).every((c) => c.startsWith('alone bun'))).toBe(true)
    expect(calls.slice(2).every((c) => c.startsWith('loaded bun'))).toBe(true)
    expect(readFileSync(b.env.FAKE_BURN_LOG, 'utf8').trim().split('\n')).toHaveLength(2) // one burner a loaded rerun, none for the alone ones
    expect(b.alerts()).toEqual([]) // --dry-run posts nothing
  })

  it('a rerun that fails every time alone is APP-likely', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    for (const ph of ['alone', 'loaded'])
      for (const n of [1, 2]) {
        writeFileSync(join(b.plan, `${ph}.${n}.out`), BUN)
        writeFileSync(join(b.plan, `${ph}.${n}.rc`), '1')
      }
    const r = b.run([sha7, 'check', '--runs', '2', '--dry-run'])
    expect(r.stdout).toMatch(/APP-likely/)
    expect(r.stdout).toMatch(/alone 0 of 2 passed/)
  })

  it('stopped (SIGINT) during a rerun: no new rerun starts, the rerun is stopped, nothing is posted, exit 143', async () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    writeFileSync(join(b.plan, 'alone.1.sleep'), '60')
    const child = spawn('node', [TRIAGE_SCRIPT, sha7, 'check', '--runs', '3'], { env: b.env, stdio: 'ignore' })
    const closed = new Promise<number | null>((res) => child.on('close', (c) => res(c)))
    const calls = join(b.plan, 'calls')
    const until = Date.now() + scaled(30_000)
    while (!existsSync(calls) && Date.now() < until) await new Promise((r) => setTimeout(r, scaled(50)))
    expect(existsSync(calls)).toBe(true)
    child.kill('SIGINT')
    expect(await closed).toBe(143)
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1) // the second alone run never started
    expect(b.alerts()).toEqual([])
  })

  it("the burner runs beside the rerun, never around it: the rerun keeps group-run.pl's own stop wait, and the burner is stopped at its end", () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    const r = b.run([sha7, 'check', '--runs', '2', '--dry-run'], {}, scaled(20_000)) // a burner left running keeps the command from ending
    expect(r.status).toBe(0)
    // every rerun, alone or loaded, ran with no GATE_STOP_WAIT of ours: a shorter stop wait would end Playwright before its web server is down
    const waits = readFileSync(join(b.plan, 'stopwait'), 'utf8').trim().split('\n')
    expect(waits).toEqual(['default', 'default', 'default', 'default'])
    // the burner's own command is a sleep: it does not hold the rerun's command
    const burn = readFileSync(b.env.FAKE_BURN_LOG, 'utf8')
    expect(burn).toMatch(/ -- sleep \d+/)
    expect(burn).not.toContain(b.env.RED_TRIAGE_RUNNER)
    // and it is gone when the run is: 2 loaded reruns, 2 burners, none left
    const pids = readFileSync(b.env.FAKE_BURN_PIDS, 'utf8').trim().split('\n').map(Number)
    expect(pids).toHaveLength(2)
    for (const p of pids) expect(() => process.kill(p, 0)).toThrow()
  })

  it('a burner that ended on its own (it did not get the lock, it failed) makes its loaded reruns no result, and the report says so', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    const failing = join(b.d, 'failing-burn.sh')
    writeFileSync(failing, '#!/usr/bin/env bash\necho "cpu-burn: refused: could not get the heavy lock" >&2\nexit 75\n')
    chmodSync(failing, 0o755)
    // the loaded reruns would FAIL if they counted: a load that never ran must not be read as one
    for (const n of [1, 2]) {
      writeFileSync(join(b.plan, `loaded.${n}.out`), BUN)
      writeFileSync(join(b.plan, `loaded.${n}.rc`), '1')
    }
    const r = b.run([sha7, 'check', '--runs', '2', '--dry-run'], { RED_TRIAGE_BURN: failing })
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/load did not run/i)
    expect(r.stdout).toMatch(/exit 75/)
    expect(r.stdout).not.toMatch(/fails under load|failed under load/i)
    expect(r.stdout).toMatch(/NO-REPRO/)
    expect(r.stdout).not.toMatch(/\d under load/) // no loaded run is claimed
  })

  it('--locked needs no lock when nothing is rerun: --parse-only, or a log with nothing to rerun', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    expect(b.run([sha7, 'check', '--dry-run', '--locked', '--parse-only']).status).toBe(0)
    writeFileSync(join(b.cache, 'logs', `${sha7}-lint.log`), 'all green\n')
    expect(b.run([sha7, 'lint', '--dry-run', '--locked']).status).toBe(0)
  })

  it("--locked is only for the lock's own child: outside a holder it is refused, with its own exit code", () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    const r = b.run([sha7, 'check', '--dry-run', '--locked'])
    expect(r.status).toBe(65)
    expect(r.stderr).toMatch(/--locked/)
    expect(existsSync(join(b.plan, 'calls'))).toBe(false)
  })

  it('inside a heavy-lock holder already (a gate, a CI job) it refuses to rerun, and says so', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    const r = b.run([sha7, 'check', '--dry-run'], { FAKE_HELD: '1' })
    expect(r.status).toBe(65) // its own code, not the 1 of a missing log or a failed post
    expect(r.stderr).toMatch(/already inside/i)
    expect(existsSync(join(b.plan, 'calls'))).toBe(false)
    // a log-only report needs no lock, so it still works there
    expect(b.run([sha7, 'check', '--dry-run', '--parse-only'], { FAKE_HELD: '1' }).status).toBe(0)
  })

  it('the load is the same number of burners in the run and in the report, and the window rule applies', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    const r = b.run([sha7, 'check', '--runs', '1', '--dry-run'], { RED_TRIAGE_BURN_CORES: '3' })
    expect(r.stdout).toContain('(3 CPU burners)')
    expect(readFileSync(b.env.FAKE_BURN_LOG, 'utf8')).toContain('--cores 3 ')
  })

  it("in the owner's CPU window (a runner's .env has CI_WORKERS) the load leaves two cores", () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    mkdirSync(join(b.d, 'actions-runner'))
    writeFileSync(join(b.d, 'actions-runner', '.env'), 'CI_WORKERS=5\n')
    const r = b.run([sha7, 'check', '--runs', '1', '--dry-run'])
    const want = Math.max(1, availableParallelism() - 2)
    expect(r.stdout).toContain(`(${want} CPU burners)`)
    expect(readFileSync(b.env.FAKE_BURN_LOG, 'utf8')).toContain(`--cores ${want} `)
  })

  it('a rerun has at most 570 s, so the burner (capped at 600 s) never ends it first', () => {
    const b = box({})
    expect(b.run(['abc1234', 'check', '--timeout', '571']).status).toBe(64)
    expect(b.run(['abc1234', 'check', '--timeout', '570', '--parse-only', '--dry-run']).status).toBe(1) // option fine; no log
  })

  it('the lock is refused (75): the report still comes, from the log alone, and says no rerun was made', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    const r = b.run([sha7, 'check', '--dry-run'], { FAKE_REFUSE: '1' })
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/heavy lock/i)
    expect(r.stdout).toMatch(/UNKNOWN/)
    expect(existsSync(join(b.plan, 'calls'))).toBe(false)
  })

  it('posts the report as one message in alerts/, once, and writes nothing else: no status, stamp, flake row or verdict file', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    for (const f of ['green.tsv', 'flakes.tsv', 'main-streak']) writeFileSync(join(b.cache, f), `${f} before\n`)
    mkdirSync(join(b.cache, 'results'))
    writeFileSync(join(b.cache, 'results', 'x'), 'x')
    const before = ls(b.cache)
    const sums = Object.fromEntries(
      before.filter((n) => !n.includes('/alerts/')).map((n) => [n, readFileSync(join(b.cache, n), 'utf8')]),
    )
    const r = b.run([sha7, 'check', '--runs', '1', '--parse-only'])
    expect(r.status).toBe(0)
    const added = ls(b.cache).filter((n) => !before.includes(n))
    expect(added).toHaveLength(1)
    expect(added[0]).toMatch(/^\/alerts\/\d+-[0-9a-f]{7}-triage\.txt$/)
    for (const [n, t] of Object.entries(sums)) expect(readFileSync(join(b.cache, n), 'utf8')).toBe(t)
    const msg = readFileSync(join(b.cache, added[0]), 'utf8')
    expect(msg.split('\n')[0]).toMatch(/^red-triage [0-9a-f]{7} check: 1 failing test/)
    expect(msg).toBe(r.stdout.replace(/\n$/, '\n'))
  })

  it('never reaches GitHub, a status, or a stamp: the script has no such call', () => {
    for (const f of ['red-triage.ts', 'red-triage-run.ts', 'red-triage-label.ts', 'red-triage-parse.ts']) {
      const src = readFileSync(join(here, f), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('//'))
        .join('\n')
      expect(src).not.toMatch(
        /\bgh\b|api\.github|green\.tsv|flakes\.tsv|main-streak|origin\/green|CI_FLAKE_FILE=|--no-verify/,
      )
    }
  })

  it('--gate-log: a gate log of any name, the commit from the log, the job called gate, the refusal said', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    const p = join(b.d, 'push-gate.txt')
    writeFileSync(p, gateLog('web browser specs, Chromium', PW_TIMEOUT, sha7))
    const r = b.run(['--gate-log', p, '--parse-only', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`red-triage ${sha7} gate: 1 failing test`)
    expect(r.stdout).toContain('apps/web/test/schedules/relay.spec.ts:95')
    expect(r.stdout).toContain('The gate stopped at: tests (web browser specs, Chromium) failed (above).')
    expect(b.alerts()).toEqual([])
  })

  it('--gate-log: a log that names no commit takes the one after the path, and without one is refused', () => {
    const b = box({})
    const p = join(b.d, 'gate.txt')
    writeFileSync(p, gateLog('the whole bridge suite', BUN_PLAIN))
    const bare = b.run(['--gate-log', p, '--parse-only', '--dry-run'])
    expect(bare.status).toBe(64)
    expect(bare.stderr).toMatch(/names no commit/)
    const r = b.run(['--gate-log', p, b.sha.slice(0, 7), '--parse-only', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`red-triage ${b.sha.slice(0, 7)} gate`)
    expect(r.stdout).toContain('apps/bridge/test/tools.test.ts')
    expect(b.run(['--gate-log', p, 'nothex', '--dry-run']).status).toBe(64)
    expect(b.run(['--gate-log', p, 'abc1234', 'def5678', '--dry-run']).status).toBe(64)
  })

  it('--gate-log on the real failing gate log (trimmed): the failing test, the refusal, the sha from the command line', () => {
    const b = box({})
    const p = join(b.d, 'real-gate.txt')
    writeFileSync(p, GATE_REAL)
    const r = b.run(['--gate-log', p, b.sha.slice(0, 7), '--parse-only', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`red-triage ${b.sha.slice(0, 7)} gate: 1 failing test`)
    expect(r.stdout).toContain('root-install-v1-gate.test.ts:60')
    expect(r.stdout).toContain('The gate stopped at: tests (vitest related) failed (above).')
  })

  it('--log finds a gate log by its own lines, whatever its name; any other odd name is still refused', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    const p = join(b.d, 'out.log')
    writeFileSync(p, gateLog('vitest related', VITEST_FAIL, sha7))
    const r = b.run(['--log', p, '--parse-only', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`red-triage ${sha7} gate`)
    expect(r.stdout).toContain('kit-tests.test.ts')
    const q = join(b.d, 'other.log')
    writeFileSync(q, BUN)
    const bad = b.run(['--log', q, '--parse-only', '--dry-run'])
    expect(bad.status).toBe(64)
    expect(bad.stderr).toContain('--gate-log')
  })

  it('--gate-log reruns the failing files like any job, finds the Playwright package of an e2e step, and posts as gate', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    const p = join(b.d, 'gate.txt')
    writeFileSync(p, gateLog('e2e specs', PW_E2E_FAIL, sha7))
    const r = b.run(['--gate-log', p, '--runs', '2'])
    expect(r.status).toBe(0)
    const calls = readFileSync(join(b.plan, 'calls'), 'utf8').trim().split('\n')
    expect(calls).toHaveLength(4)
    expect(calls[0]).toContain('alone playwright e2e e2e/tests/09-security-surface.spec.ts')
    expect(b.alerts()).toHaveLength(1)
    expect(b.alerts()[0]).toMatch(new RegExp(`-${sha7}-triage\\.txt$`))
  })

  it('a sha with no log, and a bad option, are said in one line and a non-zero exit', () => {
    const b = box({})
    const r = b.run([b.sha.slice(0, 7), 'browser', '--dry-run'])
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/no log/i)
    expect(b.run(['--bogus']).status).toBe(64)
    expect(b.run([]).status).toBe(64)
  })
})

describe('scripts/runner-fault.ts: the browser job on Titan asks it whether a red is a RUNNER fault (the same PATTERNS table)', () => {
  const ask = (text: string) => spawnSync('node', [join(here, 'runner-fault.ts')], { input: text, encoding: 'utf8' })
  it('a browser crash is a RUNNER fault, and it says why', () => {
    for (const t of ['Error: Page crashed', 'Browser closed unexpectedly', 'Received signal SIGSEGV']) {
      const r = ask(`  5 passed\n${t}\n`)
      expect([r.status, r.stdout.trim()], t).toEqual([0, 'the browser crashed'])
    }
  })
  it('the other Playwright browser deaths: a crashed target, a failed launch, a closed target with the process own signal', () => {
    for (const t of [
      'Error: Target crashed',
      'Error: Failed to launch the browser process!',
      'Error: Target page, context or browser has been closed\n  browser process ended: signal=SIGKILL',
    ])
      expect(ask(t).status, t).toBe(0)
    // a closed target on its own is a test closing its page, not a dead browser
    expect(ask('Error: Target page, context or browser has been closed').status).toBe(1)
  })
  it('a failed test always stays a failure, whatever else the log says (a stray network line, a crash Playwright counted)', () => {
    for (const t of [
      '  1 failed\n    [chromium] \u203a a.spec.ts:3:1 \u203a x\nError: getaddrinfo ENOTFOUND example.test\n',
      '  2 failed\n  1 passed\nEADDRINUSE: address already in use :::4173\n',
      '  \u2718  3 [iphone] \u203a b.spec.ts:9:1 \u203a y (1.2s)\nError: Page crashed\n',
    ])
      expect(ask(t).status, t).toBe(1)
    // no failed test, only a death before the summary
    expect(ask('  5 passed\n  1 interrupted\nError: Page crashed\n').status).toBe(0)
    expect(ask('  0 failed\nError: Target crashed\n').status).toBe(0)
  })
  it('an assertion, a timeout on its own and an empty log are not', () => {
    for (const t of ['Error: expect(received).toBe(expected)', 'Test timeout of 30000ms exceeded.', '']) {
      const r = ask(t)
      expect([r.status, r.stdout], t).toEqual([1, ''])
    }
  })
  it('a TEST-kind row (a response used after its test ended) is not a RUNNER fault either', () => {
    expect(ask('Error: Request context disposed').status).toBe(1)
  })
})
