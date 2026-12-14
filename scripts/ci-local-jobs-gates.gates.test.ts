// Part of what was ci-local-jobs-gates.test.ts (helpers: ci-local-jobs-gates-helpers.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { here, noStatus, repo, script } from './ci-local-jobs-gates-helpers'
import { listedScripts } from './vitest-list'

describe('ci-local.sh gates', () => {
  // Everything the check job runs. Running side by side must not turn any of these into a step that cannot fail.
  const gates = [
    ['check', 'typecheck '],
    ['check', 'typecheck:mod'],
    ['check', 'lint'],
    ['check', 'test --maxWorkers'],
    ['check', '--only test/schedules/'],
    ['check', '--skip test/schedules/'],
    ['check', 'test:contract'],
    ['check', 'notices:check'],
  ]

  it.each(gates)('%s: a failing %s fails the run', async (job, step) => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', job as string], { FAIL_ON: step as string })
    expect(await run.done).toBe(1)
    expect(run.out()).toContain(`✗ ${job}`)
  })

  it('browser is no job: ci-local.sh refuses it by name, and runs no browser step', async () => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', 'browser'])
    expect(await run.done).not.toBe(0)
    expect(run.out()).toContain('browser is not a job any more')
  })

  // Steps that warn: a failure reaches the run's output and the job's log, and the job stays green.
  const warnings = [
    ['check:personal', 'personal data found'],
    ['audit --prod --audit-level high', 'a high or critical advisory'],
  ]

  it('the typecheck is the default compiler on a push run; the nightly adds one tsc pass of typecheck and typecheck:mod (TALOS_TYPECHECK=tsc)', async () => {
    const push = repo()
    expect(await push.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    const typechecks = (r: ReturnType<typeof repo>) => r.calledLines().filter((l) => /^pnpm typecheck(:mod)? /.test(l))
    expect(typechecks(push)).toHaveLength(2)
    expect(typechecks(push).some((l) => l.includes('TALOS_TYPECHECK=tsc'))).toBe(false)
    const night = repo()
    expect(await night.start([...noStatus, '--jobs', 'check'], { CI_NIGHTLY: '1' }).done).toBe(0)
    const lines = typechecks(night)
    expect(lines).toHaveLength(4)
    expect(lines.filter((l) => l.includes('TALOS_TYPECHECK=tsc')).map((l) => l.split(' ')[1])).toEqual([
      'typecheck',
      'typecheck:mod',
    ])
  })

  it('the nightly’s tsc pass failing turns the nightly red, and the suites and the audit still run; a push run never runs that pass', async () => {
    const night = repo()
    const run = night.start([...noStatus, '--jobs', 'check'], { CI_NIGHTLY: '1', FAIL_ON_TSC: '1' })
    expect(await run.done).not.toBe(0)
    expect(night.log('check', 'nightly')).toContain("(tsc, the nightly's second look)")
    const lines = night.calledLines().join('\n')
    for (const later of ['test:contract', 'audit --prod --audit-level high']) expect(lines).toContain(later)
    const push = repo()
    expect(await push.start([...noStatus, '--jobs', 'check'], { FAIL_ON_TSC: '1' }).done).toBe(0)
  })

  it('a green check job ran every step, with nothing dropped', async () => {
    const r = repo()
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    const lines = r.calledLines().join('\n')
    const steps = [
      ...gates.filter(([job]) => job === 'check').map(([, step]) => step),
      ...warnings.map(([step]) => step),
    ]
    for (const step of steps) expect(lines).toContain(step as string)
  })

  it.each(warnings)('check: a failing %s warns and the job still passes', async (step, words) => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: step as string })
    expect(await run.done).toBe(0)
    expect(run.out()).toContain(`! warning: ${words}`)
    expect(run.out()).toContain('✓ check')
    expect(r.log('check')).toContain(`warning: ${words}`)
  })

  // the installer tests with a corepack pnpm first on PATH (KIT-8): a Mac's step (uname says Darwin), in the loud suites hold
  const uname = (os: string) => ({ uname: `[ "$1" = -s ] && { echo ${os}; exit 0; }\nexec /usr/bin/uname "$@"` })
  it('check: a failing corepack variant fails the run, on a Mac', async () => {
    const r = repo('', uname('Darwin'))
    const run = r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'test:corepack-install' })
    expect(await run.done).toBe(1)
    expect(run.out()).toContain('✗ check')
  })

  it('check: the corepack variant runs beside Vitest and the bun suite, in the same hold of the suites lock', async () => {
    const r = repo('', uname('Darwin'))
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(r.calledLines().filter((l) => l.includes('test:corepack-install'))).toHaveLength(1)
    const log = r.log('check')
    // together(): the three steps' own logs are added whole, so each step line is there, none of them after a loud step ended
    expect(log).toContain('+ step_corepack_install')
    expect(log).toContain('+ step_vitest')
    expect(log).toContain('+ step_bun_rest')
    // one hold for the loud group: the corepack step is inside loud_suites, not behind a second take of the mutex
    expect(log).toMatch(/ci_mutex .* suites loud_suites/)
    expect(log).not.toMatch(/ci_mutex .* suites step_corepack_install/)
  })

  it('check: the loud steps run at the same time: Vitest does not end until the corepack call has started', async () => {
    // a pnpm whose Vitest call waits (up to 20 s) for the corepack call's marker, and fails if it never comes (one after the other)
    const pnpm = `echo "pnpm $*" >> "$CALLS"
case "$*" in
  *test:corepack-install*) : > "$CALLS.corepack"; exit 0 ;;
  *"test --maxWorkers"*) for _ in $(seq 1 200); do [ -f "$CALLS.corepack" ] && exit 0; sleep 0.1; done; exit 1 ;;
esac
[ -n "\${FAIL_ON:-}" ] && [[ "$* " == *"$FAIL_ON"* ]] && exit 1
exit 0`
    const r = repo('', { ...uname('Darwin'), pnpm })
    const run = r.start([...noStatus, '--jobs', 'check'])
    expect(await run.done, run.out()).toBe(0)
  })

  it('check: a red corepack variant beside a green Vitest is named, and the red one is last in the log', async () => {
    const r = repo('', uname('Darwin'))
    const run = r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'test:corepack-install' })
    expect(await run.done).toBe(1)
    const log = r.log('check')
    expect(log).toMatch(/\[step\] \d+s exit 1: step_corepack_install/)
    expect(log).toMatch(/\[step\] \d+s exit 0: step_vitest/)
    expect(log.indexOf('[step]', log.indexOf('exit 0: step_vitest'))).toBeLessThan(
      log.lastIndexOf('exit 1: step_corepack_install'),
    )
  })

  it('check: check:personal starts after the quiet group, runs beside the loud suites, still only warns, and is read before the job ends', async () => {
    // a pnpm whose check:personal waits for Vitest's call, then takes one more second and fails: a job that did not wait for it would
    // end first (no scan-done file, no warning in the log); one that started it with the quiet group would have its line before theirs
    const pnpm = `echo "pnpm $*" >> "$CALLS"
case "$*" in
  *check:personal*)
    for _ in $(seq 1 200); do [ -f "$CALLS.vitest" ] && break; sleep 0.1; done
    sleep 1
    : > "$CALLS.personal-done"
    exit 1 ;;
  *"test --maxWorkers"*) : > "$CALLS.vitest"; exit 0 ;;
esac
exit 0`
    const r = repo('', { ...uname('Darwin'), pnpm })
    const run = r.start([...noStatus, '--jobs', 'check'])
    expect(await run.done, run.out()).toBe(0) // warn-only
    expect(existsSync(`${r.T}/calls.personal-done`)).toBe(true) // the job did not end with the scan still going
    const log = r.log('check')
    expect(log.match(/\+ pnpm check:personal/g)).toHaveLength(1)
    expect(log).toContain('warning: personal data found (a warning by default)')
    const lines = r.calledLines()
    const at = (w: string) => lines.findIndex((l) => l.includes(w))
    for (const quiet of ['test:contract', '--only test/schedules/']) {
      expect(at(quiet), quiet).toBeGreaterThanOrEqual(0)
      expect(at('check:personal'), `check:personal after ${quiet}`).toBeGreaterThan(at(quiet))
    }
  })

  it('check: a red gate before the suites still runs check:personal (after them is not an option), and a red quiet suite too', async () => {
    for (const failOn of ['lint', 'test:contract']) {
      const r = repo('', uname('Darwin'))
      const run = r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: failOn })
      expect(await run.done).toBe(1)
      expect(
        r.calledLines().some((l) => l.includes('check:personal')),
        failOn,
      ).toBe(true)
      expect(r.log('check').match(/\+ pnpm check:personal/g), failOn).toHaveLength(1)
    }
  })

  it('check: the corepack variant is skipped, and said so, off a Mac (Titan runs the whole check on Linux)', async () => {
    const r = repo('', uname('Linux'))
    const run = r.start([...noStatus, '--jobs', 'check'])
    expect(await run.done).toBe(0)
    expect(r.calledLines().some((l) => l.includes('test:corepack-install'))).toBe(false)
    expect(r.log('check')).toContain('with a corepack pnpm skipped: they run on a Mac only')
  })

  it('a failing audit does not stop the suites, and a failing suite does not skip the audit', async () => {
    const a = repo()
    expect(await a.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'audit --prod' }).done).toBe(0)
    const ran = a.calledLines().join('\n')
    expect(ran).toContain('test --maxWorkers')
    expect(ran).toContain('test:contract')

    const b = repo()
    expect(await b.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'test --maxWorkers' }).done).toBe(1)
    expect(b.calledLines().join('\n')).toContain('audit --prod --audit-level high')
  })

  it('every suite that ran side by side reaches the job log whole, in a fixed order', async () => {
    const r = repo()
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    const log = r.log('check')
    const at = ['step_contract', 'step_bun_schedules', 'step_bun_rest', 'step_vitest'].map((s) => log.indexOf(`+ ${s}`))
    expect(at.every((n) => n >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(log).toMatch(/\[step\] \d+s exit 0: step_bun_rest/)
  })

  it('a rerun of the same commit keeps the earlier logs in logs/prev; the latest keeps its name', async () => {
    const r = repo()
    expect(await r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'lint' }).done).toBe(1)
    const first = r.log('check')
    const firstSetup = readFileSync(
      join(r.home, '.cache/talos-ci/logs', `${r.git(r.clone, 'rev-parse', '--short=7', 'HEAD')}-setup.log`),
      'utf8',
    )
    expect(first).toMatch(/exit 1: pnpm lint/)
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(r.log('check')).not.toMatch(/exit 1: pnpm lint/)
    const prev = join(r.home, '.cache/talos-ci/logs/prev')
    const kept = readdirSync(prev)
    const sha = r.git(r.clone, 'rev-parse', '--short=7', 'HEAD')
    const checkKept = kept.filter((f) => f.startsWith(`${sha}-check.`) && f.endsWith('.log'))
    const setupKept = kept.filter((f) => f.startsWith(`${sha}-setup.`) && f.endsWith('.log'))
    expect(checkKept).toHaveLength(1)
    expect(readFileSync(join(prev, checkKept[0] as string), 'utf8')).toBe(first)
    expect(setupKept).toHaveLength(1)
    expect(readFileSync(join(prev, setupKept[0] as string), 'utf8')).toBe(firstSetup)
    // a third run keeps both earlier ones, not just the last
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(readdirSync(prev).filter((f) => f.startsWith(`${sha}-check.`))).toHaveLength(2)
  })

  it('check no longer runs the schedules capture check (the capture tests cover it)', async () => {
    const r = repo()
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(r.log('check')).not.toContain('step_capture')
    expect(r.calledLines().join('\n')).not.toContain('capture-schedules')
  })

  it('a commit forked before the parallel runner still runs the whole bridge suite', async () => {
    const r = repo()
    r.git(r.clone, 'rm', '-q', 'apps/bridge/scripts/test-parallel.ts')
    r.git(r.clone, 'commit', '-qm', 'old')
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    expect(r.calledLines().some((l) => l.startsWith('pnpm test:bun'))).toBe(true)
  })

  // Chronos's own suite (apps/chronos/tests/run.sh: each test file by itself; a bare `python3 -m unittest` in apps/chronos finds
  // none). It waits on real clocks and processes, so it runs in the quiet hold, after the schedules tests, and needs Python 3.9+.
  describe('check: the Chronos suite', () => {
    type Repo = ReturnType<typeof repo>
    const withChronos = (r: Repo, body = 'exit 0') => {
      mkdirSync(join(r.clone, 'apps/chronos/tests'), { recursive: true })
      writeFileSync(
        join(r.clone, 'apps/chronos/tests/run.sh'),
        `#!/bin/bash\necho "chronos-run $* PR_BASE=\${CHRONOS_PR_BASE:-}" >> "$CALLS"\n${body}\n`,
      )
      r.git(r.clone, 'add', '-A')
      r.git(r.clone, 'commit', '-qm', 'chronos')
    }
    // the version test the step makes (`python3 -c` with sys.version_info), answered as FAKE_PY says: `old` is Python 3.8
    const python3 = {
      python3:
        'case "$1" in -c) [ "${FAKE_PY:-}" = old ] && exit 1; exit 0 ;; --version) if [ "${FAKE_PY:-}" = old ]; then echo "Python 3.8.2"; else echo "Python 3.12.1"; fi ;; esac',
    }
    const runs = (r: Repo) => r.calledLines().filter((l) => l.startsWith('chronos-run'))
    const row = (r: Repo) =>
      (readFileSync(join(r.home, '.cache/talos-ci/logs/timings.tsv'), 'utf8').trim().split('\n').pop() as string).split(
        '\t',
      )

    it("runs Chronos's own runner once, after the schedules tests, without a PR base, and the job passes", async () => {
      const r = repo('', python3)
      withChronos(r)
      // a CHRONOS_PR_BASE in the runner's environment must not reach it: the range scan skips in CI
      expect(await r.start([...noStatus, '--jobs', 'check'], { CHRONOS_PR_BASE: 'origin/main' }).done).toBe(0)
      expect(runs(r)).toEqual(['chronos-run  PR_BASE='])
      const log = r.log('check')
      expect(log).toContain('+ step_chronos')
      expect(log.indexOf('+ step_chronos')).toBeGreaterThan(log.indexOf('+ step_bun_schedules'))
      expect(log).toMatch(/\[step\] \d+s exit 0: step_chronos/)
    })

    it('a failing Chronos test fails the check job', async () => {
      const r = repo('', python3)
      withChronos(r, 'echo "FAIL: test_x"; exit 1')
      const run = r.start([...noStatus, '--jobs', 'check'])
      expect(await run.done).toBe(1)
      expect(run.out()).toContain('✗ check')
      expect(r.log('check')).toContain('FAIL: test_x')
    })

    it('a red Chronos suite in a check part (ci-part/) is a red, never "not tested"', async () => {
      const r = repo('', python3)
      withChronos(r, 'exit 1')
      const run = r.start([...noStatus, '--jobs', 'check'], { CI_STATUS_PREFIX: 'ci-part' })
      expect(await run.done).toBe(1)
      expect(runs(r)).toHaveLength(1) // it ran: the red is Chronos's, not an early stop
      expect(r.log('check')).not.toContain('not tested')
    })

    it('a failing contract or schedules suite does not hide the Chronos suite', async () => {
      const r = repo('', python3)
      withChronos(r)
      expect(await r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: 'test:contract' }).done).toBe(1)
      expect(runs(r)).toHaveLength(1)
    })

    it('is skipped, and said so, where python3 is older than 3.9; the job still passes', async () => {
      const r = repo('', python3)
      withChronos(r)
      expect(await r.start([...noStatus, '--jobs', 'check'], { FAKE_PY: 'old' }).done).toBe(0)
      expect(runs(r)).toEqual([])
      expect(r.log('check')).toContain('the Chronos suite skipped: python3 3.9 or newer is needed')
    })

    it('is skipped, and said so, by a commit that has no apps/chronos', async () => {
      const r = repo('', python3)
      expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
      expect(r.log('check')).toContain('the Chronos suite skipped: this commit has no apps/chronos')
    })

    it('its time is a column of timings.tsv, appended after the bun column; - when it did not run', async () => {
      const a = repo('', python3)
      withChronos(a)
      expect(await a.start([...noStatus, '--jobs', 'check']).done).toBe(0)
      expect(row(a)[10]).toMatch(/^bun=/)
      expect(row(a)[11]).toMatch(/^chronos=\d+$/)
      const b = repo('', python3)
      expect(await b.start([...noStatus, '--jobs', 'check']).done).toBe(0)
      expect(row(b)[11]).toBe('chronos=-')
    })
  })

  // The two longest installer tests (529 s and 506 s) set the length of check's Vitest run: they are left out of it except in the
  // nightly (CI_NIGHTLY=1) and a release dispatch (CI_RELEASE=1). Vitest 5 ignores a command-line --exclude for projects, so the
  // value check really sets (TALOS_VITEST_SKIP) is handed to a real `vitest list --filesOnly` and the real file list is read.
  it('check leaves out the two long installer tests, except in the nightly and a release dispatch', async () => {
    const LONG = ['[scripts] scripts/kit-tests.test.ts', '[scripts] scripts/root-install-v1-gate.test.ts']
    const listed = async (extra: Record<string, string>) => {
      const r = repo()
      expect(await r.start([...noStatus, '--jobs', 'check'], extra).done).toBe(0)
      const lines = r.calledLines().filter((l) => /^pnpm test /.test(l) && l.includes('--maxWorkers'))
      expect(lines.length).toBeGreaterThan(0)
      expect(lines.join('\n')).not.toContain('--exclude')
      const skip = /TALOS_VITEST_SKIP=(\S*)/.exec(lines[0] as string)?.[1]
      const out = listedScripts(skip)
      expect(out.status, out.stderr).toBe(0)
      return out.files
    }
    const plain = await listed({})
    for (const f of LONG) expect(plain).not.toContain(f)
    expect(plain).toContain('[scripts] scripts/root-install.test.ts')
    for (const extra of [{ CI_NIGHTLY: '1' }, { CI_RELEASE: '1' }]) {
      const files = await listed(extra)
      for (const f of LONG) expect(files).toContain(f)
    }
  })

  // CI_VITEST_WORKERS (docs/CI-MACHINES.md): Vitest's own worker count in check; bun and every other step keep CI_WORKERS.
  describe('CI_VITEST_WORKERS', () => {
    const cores = cpus().length
    const run = async (extra: Record<string, string>, tools: Record<string, string> = {}, code = 0) => {
      const r = repo('', tools)
      const started = r.start([...noStatus, '--jobs', 'check'], { CI_WORKERS: '1', ...extra })
      const exit = await started.done
      if (code === 0) expect(exit, started.out()).toBe(0)
      else expect(exit).not.toBe(0)
      const calls = r.calledLines()
      const vitest = calls.filter((l) => /^pnpm test /.test(l) && l.includes('--maxWorkers'))
      return {
        log: r.log('check'),
        out: started.out(), // the run's own stdout: what GitHub's job log shows
        T: r.T,
        vitest: vitest.map((l) => /--maxWorkers=(\d+)/.exec(l)?.[1]),
        bun: calls.filter((l) => /^bun run .*--jobs \d+/.test(l)).map((l) => /--jobs (\d+)/.exec(l)?.[1]),
      }
    }
    it('unset: Vitest uses CI_WORKERS, and the log says so with a peak load', async () => {
      const a = await run({})
      expect(a.vitest).toEqual(['1'])
      expect(a.log).toContain('[vitest] workers 1 (CI_WORKERS)')
      expect(a.log).toMatch(/\[vitest\] peak load \d+\.\d\d/)
      expect(a.log).not.toContain('::warning::ci-local: CI_VITEST_WORKERS')
    })
    it('a valid value goes to Vitest only; bun keeps CI_WORKERS', async () => {
      if (cores < 2) return
      const base = await run({})
      const a = await run({ CI_VITEST_WORKERS: '2' })
      expect(a.vitest).toEqual(['2'])
      expect(a.bun.length).toBeGreaterThan(0)
      expect(a.bun).toEqual(base.bun) // the bun steps' --jobs are what they are without the variable
      expect(a.bun).toContain('1')
      expect(a.log).toContain('[vitest] workers 2 (CI_VITEST_WORKERS)')
    })
    it.each(['0', '-1', 'abc', '1.5', String(cores + 1)])('%s warns and falls back to CI_WORKERS', async (v) => {
      const a = await run({ CI_VITEST_WORKERS: v })
      expect(a.vitest).toEqual(['1'])
      expect(a.log).toContain(`::warning::ci-local: CI_VITEST_WORKERS '${v}' is not a whole number from 1 to ${cores}`)
      expect(a.log).toContain('[vitest] workers 1 (CI_WORKERS)')
    })
    // the step's output goes to the check log file; what reaches GitHub is report()'s result lines, fed by $RESULTS/check.warn
    it('a bad value is also a warning line in the run output (the GitHub job log), not only the check log file', async () => {
      const a = await run({ CI_VITEST_WORKERS: 'abc' })
      expect(a.out).toMatch(/ {2}! warning: CI_VITEST_WORKERS 'abc' is not a whole number from 1 to \d+/)
    })
    it('a leading-zero value counts as the number, a value with a space is bad', async () => {
      if (cores < 2) return
      expect((await run({ CI_VITEST_WORKERS: '02' })).vitest).toEqual(['2'])
      const b = await run({ CI_VITEST_WORKERS: ' 2' })
      expect(b.vitest).toEqual(['1'])
      expect(b.out).toContain("CI_VITEST_WORKERS ' 2' is not a whole number")
    })
    // a stand-in `date` that says it is Wednesday 10:00 (inside the 08:00-14:00 window), else the real one
    const wed = { date: 'case "$*" in "+%u") echo 3 ;; "+%H:%M") echo 10:00 ;; *) exec /bin/date "$@" ;; esac' }
    it('inside the weekday window a larger value is capped at TALOS_CI_DAY_WORKERS, and says so', async () => {
      if (cores < 3) return
      const a = await run({ CI_VITEST_WORKERS: '3', TALOS_CI_DAY_WORKERS: '2' }, wed)
      expect(a.vitest).toEqual(['2'])
      expect(a.log).toContain('[vitest] workers 2 (CI_VITEST_WORKERS capped by the weekday window)')
      expect(a.out).toContain('CI_VITEST_WORKERS 3 capped at 2')
      // outside the window (TALOS_CI_DAY_WINDOW off) the value stands
      const b = await run({ CI_VITEST_WORKERS: '3', TALOS_CI_DAY_WORKERS: '2', TALOS_CI_DAY_WINDOW: 'off' }, wed)
      expect(b.vitest).toEqual(['3'])
    })
    // the sampler's own sleep records its pid and its parent's (the sampler's); both are gone once the step ends, green or red
    it.each([
      ['green', 0],
      ['red', 1],
    ] as const)('the sampler and its sleep are gone after a %s Vitest step', async (_n, code) => {
      const sleeper = {
        sleep: '[ "$1" = 10 ] && echo "$$ $PPID" >> "$CALLS.sleep"\nexec /bin/sleep "$@"',
        // Vitest lasts a second, so the sampler is in its sleep when the step ends
        pnpm: 'echo "pnpm $*" >> "$CALLS"\ncase "$1" in test) /bin/sleep 1 ;; esac\n[ -n "${FAIL_ON:-}" ] && [[ "$* " == *"$FAIL_ON"* ]] && exit 1\nexit 0',
      }
      const a = await run(code === 0 ? {} : { FAIL_ON: '--maxWorkers' }, sleeper, code)
      const pids = readFileSync(`${a.T}/calls.sleep`, 'utf8').trim().split(/\s+/).map(Number)
      expect(pids.length).toBeGreaterThanOrEqual(2)
      for (const pid of pids) expect(() => process.kill(pid, 0), `pid ${pid} still alive`).toThrow()
      expect(a.log).toMatch(/\[vitest\] peak load/)
    })
    it('the workflow hands the repository variable to the ci job', () => {
      const yml = readFileSync(join(here, '..', '.github', 'workflows', 'ci-runner.yml'), 'utf8')
      expect(yml).toContain('CI_VITEST_WORKERS: ${{ vars.CI_VITEST_WORKERS }}')
    })
  })

  // CI_RELEASE=1 implies --full inside ci-local (one place), so no path can ask for a release and get the skips of a push run. The
  // command lines the check job runs (the planned steps, with their environment) of a CI_RELEASE=1 run equal those of CI_RELEASE=1 --full;
  // a plain run's differ. A desktop job hands ci.sh the same answer (TALOS_DESKTOP_FULL) for either.
  it('a CI_RELEASE=1 run plans exactly the steps of a --full one (CI_RELEASE implies FULL); a plain run does not', async () => {
    const plan = async (args: string[], extra: Record<string, string>) => {
      const r = repo()
      expect(await r.start([...noStatus, '--jobs', 'check', ...args], extra).done).toBe(0)
      return r
        .calledLines()
        .filter((l) => /^pnpm /.test(l))
        .map((l) => l.replaceAll(r.T, '<T>'))
        .sort() // check:personal and the loud steps run side by side: their order is not fixed, the set of command lines is
    }
    const release = await plan([], { CI_RELEASE: '1' })
    const releaseFull = await plan(['--full'], { CI_RELEASE: '1' })
    const plain = await plan([], {})
    expect(release.length).toBeGreaterThan(0)
    expect(release).toEqual(releaseFull)
    expect(plain).not.toEqual(release)
    const swift = readFileSync(join(here, 'ci-local/jobs-swift.sh'), 'utf8')
    expect(swift).toMatch(
      /TALOS_DESKTOP_FULL="\$\(\[ "\$FULL" = 0 \] && \[ "\$\{CI_NIGHTLY:-\}" != 1 \] && \[ "\$\{CI_RELEASE:-\}" != 1 \] \|\| echo 1\)"/,
    )
  })

  // release-publish.sh and publish-public.sh accept a sha whose local-ci/check carries "(release)", or whose nightly-ci/check is green.
  it("a release dispatch marks local-ci/check's description with (release), and a plain run does not", async () => {
    const desc = async (extra: Record<string, string>) => {
      const r = repo()
      expect(await r.start(['--ref', 'HEAD', '--jobs', 'check'], extra).done).toBe(0)
      const posts = readFileSync(join(r.T, 'gh.log'), 'utf8')
        .split('\n')
        .filter((l) => l.includes('local-ci/check'))
      return posts.filter((l) => l.includes('state=success')).join('\n')
    }
    expect(await desc({ CI_RELEASE: '1' })).toMatch(/description=passed on \S+ \(release\) in /)
    expect(await desc({})).toMatch(/description=passed on /)
    expect(await desc({})).not.toContain('(release)')
  })

  // Titan's pile 1 as a remote part (CI_REMOTE_PARTS=bridge-shard-1:titan-shard): a fake gh answers for the part's statuses and job.
  // calls.answer: pass (its status is green), gone (its job ended with no answer), lock:<n> (it has waited <n> s for a lock).
  const titanPart = (answer: string, extra: Record<string, string> = {}) => {
    const gh = [
      'PART_ANSWER=$(cat "$CALLS.answer")',
      'case "$1" in repo) echo owner/repo; exit 0 ;; esac',
      'case "$*" in',
      '  *"/actions/runs/"*) case "$PART_ANSWER" in gone) printf "titan-shard\\tcompleted\\n" ;; *) printf "titan-shard\\tin_progress\\n" ;; esac ;;',
      '  *"/statuses?"*) case "$PART_ANSWER" in',
      '    pass) printf "ci-part/bridge-shard-1\\tsuccess\\thttps://example.org/runs/1/attempts/1#titan-shard\\tpassed on titan\\n" ;;',
      '    lock:*) printf "ci-part/bridge-shard-1\\tpending\\thttps://example.org/runs/1/attempts/1#titan-shard\\twaiting for lock: %ss on titan (beat 30s): the suites lock\\n" "$(echo "$PART_ANSWER" | cut -d: -f2)" ;;',
      '  esac ;;',
      '  *) echo "$*" >> "$GH_LOG" ;;',
      'esac',
    ].join('\n')
    const r = repo('', { gh })
    writeFileSync(`${r.T}/calls.answer`, answer) // (the run's environment is cleaned: a file carries the answer)
    writeFileSync(
      join(r.clone, 'apps/bridge/scripts/test-parallel.ts'),
      '// stand-in: --pile-tools --macos-only --shard\n',
    )
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'b')
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], {
      CI_REMOTE_PARTS: 'bridge-shard-1:titan-shard',
      CI_ATTEMPT_URL: 'https://example.org/runs/1/attempts/1',
      CI_RUN_ID: '1',
      CI_PART_WAIT: '30',
      CI_PART_POLL: '1',
      ...extra,
    })
    return { r, run }
  }
  const bunRunnerCalls = (r: ReturnType<typeof repo>) =>
    r
      .calledLines()
      .filter(
        (l) =>
          l.startsWith('bun run apps/bridge/scripts/test-parallel.ts') &&
          l.includes('--skip') &&
          !l.includes('--needs'),
      )

  it("Lemnos runs only shard 2 and vitest when Titan's pile 1 answers, and the whole rest when the part is gone", async () => {
    const pass = titanPart('pass')
    expect(await pass.run.done, pass.run.out()).toBe(0)
    const passCalls = bunRunnerCalls(pass.r)
    expect(passCalls.some((l) => l.includes('--shard 2/2'))).toBe(true)
    expect(
      passCalls.some((l) => !l.includes('--shard')),
      passCalls.join('\n'),
    ).toBe(false) // no whole rest
    expect(passCalls.some((l) => l.includes('--shard 1/2'))).toBe(false)
    const gone = titanPart('gone')
    expect(await gone.run.done, gone.run.out()).toBe(0)
    const goneCalls = bunRunnerCalls(gone.r)
    expect(goneCalls.some((l) => !l.includes('--shard'))).toBe(true) // taken back: both piles, the whole rest
  })

  // Titan's pile queues for a lock Titan's other jobs share: Lemnos takes it back past its fixed 600 s cap, not
  // CI_PART_LOCK_WAIT_MAX (2700 s) of the other parts.
  it("Titan's pile 1 is taken back once it has queued for a lock longer than 600 s", async () => {
    const stuck = titanPart('lock:700')
    expect(await stuck.run.done, stuck.run.out()).toBe(0)
    expect(bunRunnerCalls(stuck.r).some((l) => l.includes('--shard 1/2'))).toBe(true) // pile 1 ran here, late
    expect(stuck.r.log('check')).toContain('waiting for a lock on titan-shard for 700s in all')
  })

  // A pile whose plan has `macos` (Titan takes the other pile): the runner is told which bridge files are macOS-only, and a machine
  // that is not a Mac refuses a pile that would need it (the plan never deals one to the other pile).
  it('a bridge pile gets --macos-only with the macOS-only files, from the bridge folder, when the plan has macos', async () => {
    // the run's folder is gone when it ends: this bun keeps a copy of the list it was given
    const r = repo('', {
      bun: `echo "bun $*" >> "$CALLS"\nwhile [ $# -gt 0 ]; do [ "$1" = --macos-only ] && cat "$2" >> "$CALLS.list"; shift; done\nexit 0`,
    })
    writeFileSync(
      join(r.clone, 'apps/bridge/scripts/test-parallel.ts'),
      '// stand-in that knows --pile-tools and --macos-only and --shard\n',
    )
    mkdirSync(join(r.clone, 'apps/bridge/test'), { recursive: true })
    writeFileSync(join(r.clone, 'apps/bridge/test/mac-thing.test.ts'), "if (process.platform === 'darwin') {}\n")
    writeFileSync(join(r.clone, 'apps/bridge/test/plain.test.ts'), 'export {}\n')
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'b')
    const run = r.start([...noStatus, '--jobs', 'bridge-shard-2'], {
      CI_STATUS_PREFIX: 'ci-part',
      CI_SHARD_TOOLS: 'tmux|tmux,macos',
    })
    expect(await run.done, run.out()).toBe(0)
    const calls = r.calledLines().filter((l) => l.includes('test-parallel.ts') && l.includes('--shard 2/2'))
    expect(calls.length).toBeGreaterThan(0)
    for (const l of calls) expect(l).toMatch(/--pile-tools tmux\|tmux,macos --macos-only \S*macos-only\.bun/)
    expect(readFileSync(join(r.T, 'calls.list'), 'utf8')).toContain('test/mac-thing.test.ts\n')
    expect(readFileSync(join(r.T, 'calls.list'), 'utf8')).not.toContain('plain.test.ts')
  })

  it('a machine that is not a Mac refuses a pile that needs macos, and says so', async () => {
    const r = repo('', {
      bun: `echo "bun $*" >> "$CALLS"\ncase " $* " in *" --needs "*) echo macos ;; esac\nexit 0`,
      uname: '[ "$1" = -s ] && { echo Linux; exit 0; }\nexec /usr/bin/uname "$@"',
    })
    writeFileSync(
      join(r.clone, 'apps/bridge/scripts/test-parallel.ts'),
      '// stand-in: --pile-tools --macos-only --shard\n',
    )
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'b')
    const run = r.start([...noStatus, '--jobs', 'bridge-shard-1'], {
      CI_STATUS_PREFIX: 'ci-part',
      CI_SHARD_TOOLS: 'tmux|tmux,macos',
    })
    await run.done // a refused part is an answer (an error status, Lemnos runs the pile), not a crash
    expect(r.log('bridge-shard-1')).toContain('bridge-shard-1 needs macOS, which')
    expect(r.calledLines().some((l) => l.includes('--shard 1/2') && !l.includes('--needs'))).toBe(false) // the pile never ran
  })

  // A commit from before --macos-only (its runner knows --pile-tools but not the tool `macos`, and exits 64 on it): a machine that
  // is not a Mac refuses the pile, so Lemnos takes it back, and the runner is never handed `macos`.
  const oldRunner = (r: ReturnType<typeof repo>) => {
    writeFileSync(
      join(r.clone, 'apps/bridge/scripts/test-parallel.ts'),
      readFileSync(join(here, 'test-parallel-pre-macos.fixture.txt'), 'utf8'), // a frozen copy: that commit may not be on main
    )
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'old runner')
  }
  it('an older runner (no --macos-only): a machine that is not a Mac refuses the pile, as macOS', async () => {
    const r = repo('', { uname: '[ "$1" = -s ] && { echo Linux; exit 0; }\nexec /usr/bin/uname "$@"' })
    oldRunner(r)
    const run = r.start([...noStatus, '--jobs', 'bridge-shard-1'], {
      CI_STATUS_PREFIX: 'ci-part',
      CI_SHARD_TOOLS: '|tmux,macos',
    })
    await run.done
    expect(r.log('bridge-shard-1')).toContain('bridge-shard-1 needs macOS, which')
    expect(r.calledLines().some((l) => l.includes('--shard 1/2') && !l.includes('--needs'))).toBe(false)
  })

  it('an older runner with no --pile-tools either (it deals by size alone): a machine that is not a Mac still refuses', async () => {
    const r = repo('', { uname: '[ "$1" = -s ] && { echo Linux; exit 0; }\nexec /usr/bin/uname "$@"' })
    oldRunner(r)
    const f = join(r.clone, 'apps/bridge/scripts/test-parallel.ts')
    writeFileSync(f, readFileSync(f, 'utf8').replaceAll('--pile-tools', '--pile-tool-list'))
    r.git(r.clone, 'commit', '-qam', 'older runner')
    const run = r.start([...noStatus, '--jobs', 'bridge-shard-1'], {
      CI_STATUS_PREFIX: 'ci-part',
      CI_SHARD_TOOLS: '|tmux,macos',
    })
    await run.done
    expect(r.log('bridge-shard-1')).toContain('bridge-shard-1 needs macOS, which')
    expect(r.calledLines().some((l) => l.includes('--shard 1/2') && !l.includes('--needs'))).toBe(false)
  })

  it('an older runner (no --macos-only) is never passed the tool macos; a Mac runs the pile', async () => {
    const r = repo('', { uname: '[ "$1" = -s ] && { echo Darwin; exit 0; }\nexec /usr/bin/uname "$@"' })
    oldRunner(r)
    const run = r.start([...noStatus, '--jobs', 'bridge-shard-2'], {
      CI_STATUS_PREFIX: 'ci-part',
      CI_SHARD_TOOLS: '|tmux,macos',
    })
    expect(await run.done, run.out()).toBe(0)
    const calls = r.calledLines().filter((l) => l.includes('--shard 2/2'))
    expect(calls.length).toBeGreaterThan(0)
    for (const l of calls) {
      expect(l).toContain('--pile-tools |tmux ')
      expect(l).not.toContain('macos')
    }
  })

  it('a plan without macos (Delphi and Cyclops, as before) never passes --macos-only', async () => {
    const r = repo()
    writeFileSync(
      join(r.clone, 'apps/bridge/scripts/test-parallel.ts'),
      '// stand-in: --pile-tools --macos-only --shard\n',
    )
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'b')
    const run = r.start([...noStatus, '--jobs', 'bridge-shard-2'], {
      CI_STATUS_PREFIX: 'ci-part',
      CI_SHARD_TOOLS: 'tmux|tmux',
    })
    expect(await run.done, run.out()).toBe(0)
    const calls = r.calledLines().filter((l) => l.includes('--shard 2/2'))
    expect(calls.length).toBeGreaterThan(0)
    for (const l of calls) expect(l).not.toContain('--macos-only')
  })

  it('CI_RELEASE must be 1 or empty, and it is part of the run settings, so a release run never reuses a plain one', async () => {
    const bad = repo()
    const run = bad.start([...noStatus, '--jobs', 'check'], { CI_RELEASE: 'yes' })
    expect(await run.done).toBe(64)
    expect(run.out()).toContain('CI_RELEASE is 1 or empty')
    const src = readFileSync(script, 'utf8')
    expect(src).toMatch(/SETTINGS=.*\$\{CI_RELEASE:\+ release\}/)
  })
})
