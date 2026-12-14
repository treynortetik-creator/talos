// Part of what was ci-local-jobs-gates.test.ts (helpers: ci-local-jobs-gates-helpers.ts).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { noStatus, repo } from './ci-local-jobs-gates-helpers'
import { report, timingsFor } from './ci-subset-report.ts'

// The sandbox workers test (scripts/sandbox-workers.test.ts): thread sessions end to end against the real relay, supervisor and
// bridge, only Claude Code faked. It runs on Linux, in the quiet hold after Chronos's suite, with TALOS_SANDBOX_E2E=1 on that one
// command (it skips without it), and a skip is a red: the no-silent-skip count must read "N of N ran".
describe('check: the sandbox workers test', () => {
  type Repo = ReturnType<typeof repo>
  const linux = { uname: '[ "$1" = -s ] && { echo Linux; exit 0; }\nexec /usr/bin/uname "$@"' }
  // a fake pnpm that writes down each call with the switch it saw, exits 1 when the call has $FAIL_ON, and answers the
  // no-silent-skip reporter as $FAKE_COUNT says
  const pnpm = `echo "pnpm $* SANDBOX=\${TALOS_SANDBOX_E2E:-}" >> "$CALLS"
[ -n "\${FAIL_ON:-}" ] && [[ "$* " == *"$FAIL_ON"* ]] && exit 1
case "$*" in *sandbox-workers.test.ts*) echo "no-silent-skip: scripts/sandbox-workers.test.ts: \${FAKE_COUNT:-6 of 6} ran" ;; esac
exit 0`
  const withTest = (r: Repo) => {
    mkdirSync(join(r.clone, 'scripts'), { recursive: true })
    writeFileSync(join(r.clone, 'scripts/sandbox-workers.test.ts'), '// stand-in\n')
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'sandbox workers test')
  }
  const runs = (r: Repo) => r.calledLines().filter((l) => l.includes('sandbox-workers.test.ts'))

  it('runs once, with the switch on that one command, after Chronos in the quiet hold; the job passes', async () => {
    const r = repo('', { ...linux, pnpm })
    withTest(r)
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(runs(r)).toEqual([
      'pnpm exec vitest run --project scripts scripts/sandbox-workers.test.ts --retry=0 --reporter=default ' +
        `--reporter=${r.clone}/scripts/ci-no-silent-skip.ts SANDBOX=1`,
    ])
    // no other call saw the switch
    expect(r.calledLines().filter((l) => l.endsWith('SANDBOX=1'))).toHaveLength(1)
    const log = r.log('check')
    expect(log).toMatch(/\[step\] \d+s exit 0: step_sandbox_workers/)
    expect(log.indexOf('+ step_sandbox_workers')).toBeGreaterThan(log.indexOf('+ step_bun_schedules'))
    expect(log.indexOf('+ step_sandbox_workers')).toBeLessThan(log.indexOf('+ step_bun_rest'))
  })

  it.each(['0 of 6', '5 of 6'])(
    'a count of "%s ran" is a red: a skipped test never passes in silence',
    async (count) => {
      const r = repo('', { ...linux, pnpm })
      withTest(r)
      expect(await r.start([...noStatus, '--jobs', 'check'], { FAKE_COUNT: count }).done).toBe(1)
      expect(runs(r)).toHaveLength(1)
    },
  )

  it('a red run, and a run that printed no count, fail the job', async () => {
    const a = repo('', { ...linux, pnpm })
    withTest(a)
    expect(await a.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'sandbox-workers' }).done).toBe(1)
    const b = repo('', { ...linux, pnpm: 'echo "pnpm $*" >> "$CALLS"; exit 0' })
    withTest(b)
    expect(await b.start([...noStatus, '--jobs', 'check']).done).toBe(1)
  })

  it('a red contract suite does not hide it', async () => {
    const r = repo('', { ...linux, pnpm })
    withTest(r)
    expect(await r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'test:contract' }).done).toBe(1)
    expect(runs(r)).toHaveLength(1)
  })

  it('is skipped, and said so, off Linux and by a commit that has no such test; the job still passes', async () => {
    const mac = repo('', { uname: '[ "$1" = -s ] && { echo Darwin; exit 0; }\nexec /usr/bin/uname "$@"', pnpm })
    withTest(mac)
    expect(await mac.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(runs(mac)).toEqual([])
    expect(mac.log('check')).toContain('the sandbox workers test skipped: it runs on Linux only')
    const old = repo('', { ...linux, pnpm })
    expect(await old.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(runs(old)).toEqual([])
    expect(old.log('check')).toContain(
      'the sandbox workers test skipped: this commit has no scripts/sandbox-workers.test.ts',
    )
  })
})

// A red suite never hides the ones after it. A push run stops at the first red one and says what it left out, one
// `NOT RUN: <suite> (<why>)` line each; a hostile run (CI_HOSTILE=1) runs the later suites too, and the job still fails.
describe('check: a red suite and the suites after it', () => {
  const uname = { uname: '[ "$1" = -s ] && { echo Darwin; exit 0; }\nexec /usr/bin/uname "$@"' }
  const QUIET_RED = 'step_contract, step_bun_schedules, step_chronos or step_sandbox_workers failed'
  const notRun = (log: string) => log.split('\n').filter((l) => l.startsWith('NOT RUN: '))
  const ran = (r: ReturnType<typeof repo>, what: string) => r.calledLines().some((l) => l.includes(what))

  it('a red contract suite: the schedules suite and the loud suites are NOT RUN, each said once, and they never ran', async () => {
    const r = repo('', uname)
    expect(await r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'test:contract' }).done).toBe(1)
    expect(notRun(r.log('check'))).toEqual([
      'NOT RUN: step_bun_schedules (step_contract failed)',
      `NOT RUN: step_bun_rest (${QUIET_RED})`,
      `NOT RUN: step_vitest (${QUIET_RED})`,
      `NOT RUN: step_corepack_install (${QUIET_RED})`,
    ])
    for (const what of [
      '--only test/schedules/',
      '--skip test/schedules/',
      'test --maxWorkers',
      'test:corepack-install',
    ])
      expect(ran(r, what), what).toBe(false)
  })

  it('a hostile run runs every later suite after a red one, says nothing NOT RUN, and the job still fails', async () => {
    const r = repo('', uname)
    const run = r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'test:contract', CI_HOSTILE: '1' })
    expect(await run.done, run.out()).toBe(1)
    expect(notRun(r.log('check', 'hostile'))).toEqual([]) // a hostile run's own log folder
    for (const what of [
      '--only test/schedules/',
      '--skip test/schedules/',
      'test --maxWorkers',
      'test:corepack-install',
    ])
      expect(ran(r, what), what).toBe(true)
    expect(run.out()).toContain('✗ check')
  })

  it('a red bun rest suite: nothing is NOT RUN (Vitest and the corepack variant ran beside it), and the run is red', async () => {
    const a = repo('', uname)
    expect(await a.start([...noStatus, '--jobs', 'check'], { FAIL_ON: '--skip test/schedules/' }).done).toBe(1)
    expect(notRun(a.log('check'))).toEqual([]) // corepack ran beside them, so nothing is left unrun
    expect(ran(a, 'test:corepack-install')).toBe(true)
    expect(ran(a, 'test --maxWorkers')).toBe(true)
    const b = repo('', uname)
    expect(
      await b.start([...noStatus, '--jobs', 'check'], { FAIL_ON: '--skip test/schedules/', CI_HOSTILE: '1' }).done,
    ).toBe(1)
    expect(notRun(b.log('check', 'hostile'))).toEqual([])
    expect(ran(b, 'test:corepack-install')).toBe(true)
  })

  // One test for each red step and each of hostile or not: six ci-local runs in one test took 14 s alone, and over its 60 s under the
  // push gate's load (it timed out at 60,010 ms, 07:00 on 11-25), where each run alone has a budget of its own.
  it.each(
    ['', '1'].flatMap((hostile) =>
      (
        [
          ['typecheck ', ['typecheck:mod', 'lint', 'notices:check']],
          ['typecheck:mod', ['lint', 'notices:check']],
          ['lint', ['notices:check']],
        ] as const
      ).map(([red, after]) => ({ hostile, red, after })),
    ),
  )(
    'a red quick gate ($red, hostile=$hostile) leaves out the gates after it, every suite and the audit, each said with the red step named (hostile too: they are no suite)',
    async ({ hostile, red, after }) => {
      const r = repo('', uname)
      const run = r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: red, CI_HOSTILE: hostile })
      expect(await run.done).toBe(1)
      const why = `pnpm ${red.trim()} failed`
      expect(notRun(r.log('check', hostile ? 'hostile' : ''))).toEqual(
        [
          ...after,
          'step_contract',
          'step_bun_schedules',
          'step_chronos',
          'step_sandbox_workers',
          'step_bun_rest',
          'step_vitest',
          'step_corepack_install',
          'audit',
        ].map((n) => `NOT RUN: ${n} (${why})`),
      )
      expect(ran(r, 'test:contract'), `${red} hostile=${hostile}`).toBe(false)
      expect(ran(r, 'audit --prod'), `${red} hostile=${hostile}`).toBe(false)
    },
  )

  it('a green run says nothing NOT RUN', async () => {
    const r = repo('', uname)
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(notRun(r.log('check'))).toEqual([])
  })
})

// A hostile or nightly run of a commit shares its sha with the push run, and a rerun moves the earlier logs of a name away: so
// each kind of run has a log folder of its own (ci_logs_dir), and the push run's logs, prev/ and timings.tsv are never touched.
describe("check: the logs of a hostile or nightly run are not the push run's", () => {
  const kinds = [
    ['hostile', 'CI_HOSTILE', 'hostile'],
    ['nightly', 'CI_NIGHTLY', 'nightly'],
  ] as const
  it.each(kinds)(
    "a %s run of the same commit leaves the push run's log, prev/ and timings.tsv alone",
    async (_k, env, dir) => {
      const r = repo()
      const logs = join(r.home, '.cache/talos-ci/logs')
      const sha = r.git(r.clone, 'rev-parse', '--short=7', 'HEAD')
      expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
      const pushLog = readFileSync(join(logs, `${sha}-check.log`), 'utf8')
      const pushRows = readFileSync(join(logs, 'timings.tsv'), 'utf8')
      const pushSetup = readFileSync(join(logs, `${sha}-setup.log`), 'utf8')
      expect(await r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'lint', [env]: '1' }).done).toBe(1)
      // the push run's files are as it left them, and nothing was moved to prev/
      expect(readFileSync(join(logs, `${sha}-check.log`), 'utf8')).toBe(pushLog)
      expect(readFileSync(join(logs, `${sha}-setup.log`), 'utf8')).toBe(pushSetup)
      expect(readFileSync(join(logs, 'timings.tsv'), 'utf8')).toBe(pushRows)
      expect(existsSync(join(logs, 'prev'))).toBe(false)
      // the run's own are in its folder, and a rerun of it rotates there
      const own = join(logs, dir)
      expect(readFileSync(join(own, `${sha}-check.log`), 'utf8')).toMatch(/exit 1: pnpm lint/)
      expect(readFileSync(join(own, 'timings.tsv'), 'utf8').trim().split('\n')).toHaveLength(1)
      expect(await r.start([...noStatus, '--jobs', 'check'], { [env]: '1' }).done).toBe(0)
      expect(readdirSync(join(own, 'prev')).filter((f) => f.startsWith(`${sha}-check.`))).toHaveLength(1)
      expect(readFileSync(join(logs, `${sha}-check.log`), 'utf8')).toBe(pushLog)
      expect(readFileSync(join(logs, 'timings.tsv'), 'utf8')).toBe(pushRows)
    },
  )

  it("ci-subset-report reads the push run's walls, never a hostile run's of the same commit (it showed hostile walls for 43db7b2)", async () => {
    // a slow hostile run: its check job takes 6 s longer than the push run's
    const r = repo('step_contract() { [ -z "${SLOWMO:-}" ] || sleep 6; }')
    const logs = join(r.home, '.cache/talos-ci/logs')
    const sha = r.git(r.clone, 'rev-parse', '--short=7', 'HEAD')
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    appendFileSync(join(logs, `${sha}-check.log`), 'the macOS-only tests, here: x\n') // what a check with Titan on logs
    const wallOf = (dir: string) => timingsFor(readFileSync(join(logs, dir, 'timings.tsv'), 'utf8'), sha)?.check
    const pushWall = wallOf('')
    expect(await r.start([...noStatus, '--jobs', 'check'], { CI_HOSTILE: '1', SLOWMO: '1' }).done).toBe(0)
    // no wall-time limit: the push run's row is the same after the hostile run, the hostile run's is in its own folder, and the
    // report shows the push run's
    expect(wallOf('')).toBe(pushWall)
    expect(wallOf('hostile')).not.toBe(pushWall)
    expect(report(logs, { shas: [sha] })).toContain(`| ${pushWall}/-/-/- |`)
  })

  it('a failed job says in its status where its log is: the folder of its own kind of run', async () => {
    for (const [extra, dir] of [
      [{ CI_HOSTILE: '1' }, 'hostile/'],
      [{ CI_NIGHTLY: '1' }, 'nightly/'],
      [{}, ''],
    ] as const) {
      const r = repo()
      const sha = r.git(r.clone, 'rev-parse', '--short=7', 'HEAD')
      expect(await r.start(['--ref', 'HEAD', '--jobs', 'check'], { FAIL_ON: 'lint', ...extra }).done).toBe(1)
      expect(readFileSync(r.env.GH_LOG as string, 'utf8')).toContain(
        `see ~/.cache/talos-ci/logs/${dir}${sha}-check.log`,
      )
    }
  })
})

// The mod job runs the real Claude CLI and a throwaway npm copy of it (claude_at). It reaches them only with CI_MOD_REAL=1, which the
// CI runner sets and a hand run sets on purpose; a probe or a test never does. Every test here puts stubs for claude and npm first
// on the PATH that write a marker, and the real binaries are never named: nothing falls through to them.
describe('the mod job reaches claude and npm only on purpose (CI_MOD_REAL=1)', () => {
  const stubs = {
    claude: `case "$1" in --version) echo "\${FAKE_CLAUDE_VERSION:-2.1.312} (Claude Code)"; exit 0 ;; esac\necho "claude \${CI_MOD_REAL:-unset} $*" >> "$MARKER"`,
    npm: 'echo "npm ${CI_MOD_REAL:-unset} $*" >> "$MARKER"',
  }
  const modRepo = (version = '2.1.312') => {
    const r = repo('', stubs)
    mkdirSync(join(r.clone, 'plugins/talos-app-mod'), { recursive: true })
    writeFileSync(join(r.clone, 'plugins/talos-app-mod/CLAUDE_CODE_VERSION'), `${version}\n`)
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'mod')
    const marker = join(r.T, 'marker')
    const go = (extra: Record<string, string> = {}, ...args: string[]) =>
      r.start([...noStatus, '--jobs', 'mod', ...args], { MARKER: marker, ...extra })
    const reached = () => (existsSync(marker) ? readFileSync(marker, 'utf8') : '')
    return { r, go, reached }
  }
  const REFUSED = 'claude_at: refused: the mod job runs the real claude and npm only with CI_MOD_REAL=1'

  it('without CI_MOD_REAL the job is red with one plain line, and neither claude nor npm is reached', async () => {
    const { r, go, reached } = modRepo()
    const run = go()
    expect(await run.done, run.out()).toBe(1)
    expect(run.out()).toContain('✗ mod')
    expect(r.log('mod')).toContain(REFUSED)
    expect(r.log('mod')).not.toContain('not tested')
    expect(reached()).toBe('') // no `npm exec` and no claude run was made
  })

  it('a CI_MOD_REAL that is not exactly 1 refuses too', async () => {
    for (const v of ['0', 'yes', '']) {
      const { go, reached } = modRepo()
      expect(await go({ CI_MOD_REAL: v }).done, v).toBe(1)
      expect(reached(), v).toBe('')
    }
  })

  it('with CI_MOD_REAL=1 the stubs are called: the local claude when its version is the pinned one, else a throwaway npm copy', async () => {
    const a = modRepo()
    expect(await a.go({ CI_MOD_REAL: '1' }).done).toBe(0)
    expect(a.reached()).toMatch(/^claude unset plugin validate plugins\/talos-app-mod\nclaude unset plugin test /)
    const b = modRepo()
    expect(await b.go({ CI_MOD_REAL: '1', FAKE_CLAUDE_VERSION: '9.9.9' }).done).toBe(0)
    expect(b.reached()).toContain(
      'npm unset exec --yes --package=@anthropic-ai/claude-code@2.1.312 -- claude plugin validate',
    )
    expect(b.reached()).not.toContain('claude unset plugin') // the local one answered --version only
  })

  it('the variable is not in the environment of anything the job starts (ci-local keeps it to its own shell)', async () => {
    const { go, reached } = modRepo()
    expect(await go({ CI_MOD_REAL: '1' }).done).toBe(0)
    expect(reached()).not.toMatch(/CI_MOD_REAL|claude 1 /) // the stubs print the value they see: "unset"
    expect(reached()).toContain('claude unset ')
  })

  it('an empty or malformed version is refused with the variable set, and nothing is reached', async () => {
    for (const v of ['', '2.1', 'v2.1.312', '2.1.312-beta', '$(touch x)', '2.1.x']) {
      const { r, go, reached } = modRepo(v)
      const run = go({ CI_MOD_REAL: '1' })
      expect(await run.done, v).toBe(1)
      expect(r.log('mod'), v).toContain('claude_at: refused: the Claude Code version is')
      expect(reached(), v).toBe('')
    }
  })

  it('latest is a version too: the advisory run (--latest) is allowed with the variable, and still refused without', async () => {
    const a = modRepo()
    expect(await a.go({ CI_MOD_REAL: '1' }, '--latest').done).toBe(0)
    expect(a.reached()).toContain('claude-code@latest')
    const b = modRepo()
    expect(await b.go({}, '--latest').done).toBe(1)
    expect(b.reached()).toBe('')
  })
})
