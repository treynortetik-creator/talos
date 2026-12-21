// Part of what was ci-local-jobs.test.ts (helpers: ci-local-jobs-helpers.ts).
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { dirs, here, noStatus, repo } from './ci-local-jobs-helpers'

describe('ci-local.sh: a job cannot outlive its run', () => {
  const alive = (pid: number) => spawnSync('kill', ['-0', String(pid)]).status === 0
  const pidIn = (f: string) => Number(readFileSync(f, 'utf8'))
  const started = (f: string) =>
    // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
    vi.waitUntil(() => existsSync(f) && readFileSync(f, 'utf8').trim() !== '', { timeout: 30_000, interval: 25 })

  it('a cancelled run leaves nothing working in its worktree, even a detached server that ignores signals', async () => {
    // Like Playwright's web server: a process group of its own, so no signal to the job's group reaches it.
    const r = repo(`
job_web() { set -m; bash -c 'trap "" INT TERM HUP; exec sleep 120' & echo "$!" > "$HOME/server"; set +m; wait; }`)
    const run = r.start([...noStatus, '--jobs', 'web'])
    await started(join(r.home, 'server'))
    const server = pidIn(join(r.home, 'server'))
    expect(alive(server)).toBe(true)
    run.child.kill('SIGTERM')
    expect(await run.done).toBe(130)
    expect(alive(server)).toBe(false)
  })

  // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
  it('a run killed outright with no run after it: its watchdog stops the jobs and clears the record', async () => {
    const r = repo(`
job_long() { sleep 120 & echo "$!" > "$HOME/child"; wait; }`)
    const run = r.start([...noStatus, '--jobs', 'long'])
    await started(join(r.home, 'child'))
    const child = pidIn(join(r.home, 'child'))
    run.child.kill('SIGKILL')
    await run.done
    // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => !alive(child), { timeout: 20_000, interval: 50 })
    const runs = join(r.home, '.cache/talos-ci/runs')
    // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => readdirSync(runs).length === 0, { timeout: 20_000, interval: 50 })
  })

  it('a job that finished leaves no background process behind, on a green run too', async () => {
    const r = repo(`
job_leaky() { sleep 120 & echo "$!" > "$HOME/left"; }`)
    expect(await r.start([...noStatus, '--jobs', 'leaky']).done).toBe(0)
    expect(alive(pidIn(join(r.home, 'left')))).toBe(false)
  })

  it('results live with the run: the slot temp dir holds none, and nothing is left when the run ends', async () => {
    const r = repo(`
job_probe() { ls "$SLOT_TMP" > "$HOME/slot-tmp"; echo "$RESULTS" > "$HOME/results"; }`)
    expect(await r.start([...noStatus, '--jobs', 'probe']).done).toBe(0)
    expect(readFileSync(join(r.home, 'slot-tmp'), 'utf8')).not.toContain('results')
    expect(readFileSync(join(r.home, 'results'), 'utf8')).toContain('/runs/')
    expect(readdirSync(join(r.home, '.cache/talos-ci/runs'))).toEqual([])
  })
})

describe('ci-local.sh shared setup', () => {
  it('installs and builds once, before any job', async () => {
    const r = repo()
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    const lines = r.calledLines()
    expect(lines[0]).toContain('pnpm install --frozen-lockfile')
    expect(lines[1]).toContain('pnpm build')
    expect(lines.filter((l) => l.includes('pnpm install'))).toHaveLength(1)
    expect(lines.filter((l) => /^pnpm build/.test(l))).toHaveLength(1)
  })

  it('a desktop-only run installs (its Swift tests run the real bridge CLI from source) and does not build', async () => {
    const r = repo('\njob_desktop() { :; }\n')
    expect(await r.start([...noStatus, '--jobs', 'desktop']).done).toBe(0)
    const lines = r.calledLines()
    expect(lines.filter((l) => l.startsWith('pnpm install --frozen-lockfile'))).toHaveLength(1)
    expect(lines.filter((l) => /^pnpm build/.test(l))).toEqual([])
  })

  it('a mod-only run needs no node_modules: no install, no build', async () => {
    const r = repo('\njob_mod() { :; }\n')
    expect(await r.start([...noStatus, '--jobs', 'mod']).done).toBe(0)
    expect(existsSync(join(r.T, 'calls')) ? r.calledLines().filter((l) => l.startsWith('pnpm')) : []).toEqual([])
  })

  it('a job that needs no dependencies does not pay for the install', async () => {
    const r = repo('\njob_plain() { :; }\n')
    expect(await r.start([...noStatus, '--jobs', 'plain']).done).toBe(0)
    expect(existsSync(r.env.CALLS)).toBe(false)
  })

  it("a job's temp folder and files are its owner's alone, under a runner whose default umask is 0002", async () => {
    const r = repo(`
job_perm() { job_tmp perm && mkdir "$TMPDIR/made" && : > "$TMPDIR/made/f" &&
  perl -e 'printf "%o ", (stat $_)[2] & 07777 for @ARGV' "$TMPDIR/made" "$TMPDIR/made/f" > "$HOME/modes"; }`)
    // perl's stat, not \`stat -c\` (GNU only; macOS stat has no -c), so the case runs on every CI machine
    // BASH_ENV runs before the script: the shell starts with talos-ci's runner default (systemd's user manager: 0002)
    const before = join(r.T, 'umask-0002.sh')
    writeFileSync(before, 'umask 0002\n')
    expect(await r.start([...noStatus, '--jobs', 'perm'], { BASH_ENV: before }).done).toBe(0)
    expect(readFileSync(join(r.home, 'modes'), 'utf8').trim()).toBe('755 644')
  })

  it.each([
    ['pnpm install', 'install --frozen-lockfile'],
    ['pnpm build', 'build'],
  ])('a failed %s fails every job that needed it, with the reason in its log', async (what, arg) => {
    const r = repo('\njob_plain() { :; }\n')
    const run = r.start([...noStatus, '--jobs', 'check,plain'], { FAIL_ON: arg })
    expect(await run.done).toBe(1)
    expect(run.out()).toContain('✗ check')
    expect(run.out()).toContain('✓ plain')
    expect(r.log('check')).toContain(`setup failed: ${what}`)
    expect(r.calledLines().filter((l) => l.includes('test'))).toEqual([])
  })
})

describe('the parts of check that run on another machine, and the Linux report job (docs/CI-MACHINES.md)', () => {
  const PART = { CI_STATUS_PREFIX: 'ci-part' }
  /** The commit's bridge runner knows --shard (a newer runner), committed in the clone and tested from there. */
  const withShard = (r: ReturnType<typeof repo>) => {
    writeFileSync(join(r.clone, 'apps/bridge/scripts/test-parallel.ts'), '// knows --shard K/N\n')
    r.git(r.clone, 'commit', '-qam', 'runner with --shard')
  }

  it('bridge-shard-K runs its half of the rest files: --skip test/schedules/ --shard K/2, on CI_PART_JOBS processes', async () => {
    for (const k of [1, 2]) {
      const r = repo()
      withShard(r)
      const run = r.start([...noStatus, '--jobs', `bridge-shard-${k}`], { ...PART, CI_PART_JOBS: '3' })
      expect(await run.done, run.out()).toBe(0)
      const bun = r.calledLines().filter((l) => l.startsWith('bun run apps/bridge/scripts/test-parallel.ts'))
      expect(bun, String(k)).toHaveLength(1)
      expect(bun[0]).toMatch(new RegExp(`--jobs 3 .*--skip test/schedules/ --shard ${k}/2 `))
      expect(
        r.calledLines().some((l) => l.startsWith('pnpm install --frozen-lockfile')),
        'the one install',
      ).toBe(true)
    }
  })

  it('a commit whose runner has no --shard: the part runs nothing and says so (Lemnos runs every file, as before)', async () => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', 'bridge-shard-1'], PART)
    expect(await run.done, run.out()).toBe(0)
    expect(run.out()).toContain("bridge-shard-1: this commit's bridge runner has no --shard")
    expect(existsSync(join(r.T, 'calls')) ? r.calledLines().filter((l) => l.startsWith('bun ')) : []).toEqual([])
  })

  it('vitest runs the root suite on CI_PART_WORKERS workers, with no retry and the flake log of check', async () => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', 'vitest'], { ...PART, CI_PART_WORKERS: '4' })
    expect(await run.done, run.out()).toBe(0)
    const v = r.calledLines().filter((l) => l.startsWith('pnpm test '))
    expect(v).toEqual([
      expect.stringMatching(
        /^pnpm test --maxWorkers=4 .*--retry=0 --reporter=default --reporter=.+ci-flake-vitest\.ts/,
      ),
    ])
  })

  // The WSL distro's tests (scripts/windows-distro.test.ts) are off the push lanes (owner, 11-25: Windows and Linux are back-burner,
  // Mac first): the Vitest config leaves them out unless TALOS_LINUX_LANE=1, which Titan's Linux check, Hestia's linux job, the
  // nightly and every --full run (a dispatch) set. So Lemnos's check, the gate's tests and a plain `pnpm test` do not run them.
  it('the WSL distro tests are off the push lanes: the Vitest config leaves them out, unless TALOS_LINUX_LANE=1', () => {
    const listed = (lane: string) => {
      const out = spawnSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly', '--project', 'scripts'], {
        cwd: join(here, '..'),
        encoding: 'utf8',
        env: {
          ...process.env,
          VITEST: '',
          VITEST_MODE: '',
          VITEST_POOL_ID: '',
          VITEST_WORKER_ID: '',
          NODE_ENV: '',
          TALOS_LINUX_LANE: lane,
          TALOS_VITEST_SKIP: '',
        },
      })
      expect(out.status, out.stderr).toBe(0)
      return out.stdout.split('\n').map((l) => l.replace(/^\[[^\]]*\] /, '').trim())
    }
    const push = listed('')
    expect(push).toContain('scripts/heavy-lock.test.ts') // the rest of the project is there
    expect(push).not.toContain('scripts/windows-distro.test.ts')
    expect(listed('1')).toContain('scripts/windows-distro.test.ts')
  })

  it('check runs the root suite with TALOS_LINUX_LANE on Linux (Titan), in the nightly and on --full; never on a Mac push', async () => {
    const pnpm = 'echo "pnpm $* LANE=${TALOS_LINUX_LANE:-}" >> "$CALLS"'
    const lane = async (args: string[], extra: Record<string, string>, tools: Record<string, string> = {}) => {
      const r = repo('', { pnpm, ...tools })
      const run = r.start([...noStatus, '--jobs', 'vitest', ...args], { CI_STATUS_PREFIX: 'ci-part', ...extra })
      expect(await run.done, run.out()).toBe(0)
      return r.calledLines().find((l) => l.startsWith('pnpm test ')) ?? ''
    }
    // a Mac, a push: uname is stubbed so the case means the same on any host (on Titan's Linux the real uname said Linux)
    expect(await lane([], {}, { uname: 'echo Darwin' })).toMatch(/LANE=$/)
    expect(await lane([], {}, { uname: 'echo Linux' })).toMatch(/LANE=1$/) // Titan
    expect(await lane([], { CI_NIGHTLY: '1' })).toMatch(/LANE=1$/)
    expect(await lane(['--full'], {})).toMatch(/LANE=1$/)
  })

  it('check hands TALOS_RACE_DENSE=1 to every bun test run in the nightly and the hostile nightly, and to none on a push or --full run', async () => {
    const bun = '[ "$1" = --version ] && { echo 1.4.4; exit 0; }\necho "bun $* DENSE=${TALOS_RACE_DENSE:-}" >> "$CALLS"'
    const dense = async (args: string[], extra: Record<string, string>) => {
      const r = repo('', { bun })
      const run = r.start([...noStatus, '--jobs', 'check', ...args], { ...extra })
      expect(await run.done, run.out()).toBe(0)
      return r
        .calledLines()
        .filter((l) => l.startsWith('bun run apps/bridge/scripts/test-parallel.ts') && l.includes('--skip'))
    }
    const inherited = { TALOS_RACE_DENSE: '1' } // a stray value from outside is overridden, never passed on
    const push = await dense([], inherited)
    expect(push.length).toBeGreaterThan(0) // the bun run is there to look at
    for (const l of push) expect(l).toMatch(/DENSE=$/)
    for (const l of await dense(['--full'], inherited)) expect(l).toMatch(/DENSE=$/) // --full alone is not the nightly
    for (const lane of ['CI_NIGHTLY', 'CI_HOSTILE']) {
      const calls = await dense([], { [lane]: '1' })
      expect(calls.length, lane).toBeGreaterThan(0)
      for (const l of calls) expect(l, lane).toMatch(/DENSE=1$/)
    }
  })

  it('linux runs the supervisor files, the permission hook, the secret store and history-corrupt.test.ts on 2 processes, then the WSL distro’s Vitest file, under report-ci/', async () => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', 'linux'], { CI_STATUS_PREFIX: 'report-ci' })
    expect(await run.done, run.out()).toBe(0)
    const bun = r.calledLines().filter((l) => l.startsWith('bun run apps/bridge/scripts/test-parallel.ts'))
    expect(bun).toEqual([
      expect.stringMatching(/--jobs 2 .*--only test\/supervisor\/ /),
      expect.stringMatching(/--jobs 2 .*--only test\/permission-hook\.test\.ts /),
      expect.stringMatching(/--jobs 2 .*--only test\/secrets-store\.test\.ts /),
      expect.stringMatching(/--jobs 2 .*--only test\/history-corrupt\.test\.ts /),
    ])
    expect(r.calledLines().filter((l) => l.includes('vitest run'))).toEqual([
      expect.stringMatching(/vitest run --project scripts scripts\/windows-distro\.test\.ts/),
    ])
  })

  it('linux also runs the script tests that skip on macOS, picked by their own condition and named in its log; one that skipped whole fails it', async () => {
    // a pnpm that prints what the no-silent-skip reporter would, for the Linux-only file
    const pnpm = `echo "pnpm $*" >> "$CALLS"
case "$*" in *ci-no-silent-skip*)
  case "\${RAN:-all}" in
    all) echo "no-silent-skip: scripts/a-linux.test.ts: 2 of 2 ran" ;;
    one) echo "no-silent-skip: scripts/a-linux.test.ts: 1 of 2 ran" ;;
    none) ;; # the file never ran: no count line at all
  esac ;;
esac
exit 0`
    // all ran: green; one test skipped on Linux, or the file never ran: red, with the file named
    for (const [ran, why] of [
      ['all', ''],
      ['one', 'scripts/a-linux.test.ts (1 of 2 ran)'],
      ['none', 'scripts/a-linux.test.ts (no count: it never ran)'],
    ] as const) {
      const allSkipped = ran !== 'all'
      const r = repo('', { pnpm })
      // built in two pieces: the Linux job's own grep must not pick this file for the line itself
      const linuxOnly = 'it.runIf(process.platform === ' + "'linux')('x', () => {})\n"
      writeFileSync(join(r.clone, 'scripts/a-linux.test.ts'), linuxOnly)
      writeFileSync(join(r.clone, 'scripts/b-mac.test.ts'), "it.skipIf(process.platform !== 'darwin')('y', () => {})\n")
      r.git(r.clone, 'add', 'scripts/a-linux.test.ts', 'scripts/b-mac.test.ts')
      r.git(r.clone, 'commit', '-qm', 'two script tests')
      const run = r.start([...noStatus, '--jobs', 'linux'], {
        CI_STATUS_PREFIX: 'report-ci',
        RAN: ran,
      })
      expect(await run.done, run.out()).toBe(allSkipped ? 1 : 0)
      const vitest = r.calledLines().filter((l) => l.includes('vitest run'))
      expect(vitest[1]).toMatch(
        /vitest run --project scripts scripts\/a-linux\.test\.ts +--retry=0 --reporter=default --reporter=.+ci-no-silent-skip\.ts/,
      )
      expect(vitest.join('\n')).not.toContain('b-mac')
      expect(r.log('linux')).toContain('the script tests that skip on macOS, run here: scripts/a-linux.test.ts')
      if (allSkipped) expect(r.log('linux')).toContain(`skipped on this Linux box: ${why}`)
    }
  })
})

// part_lockwait reads the clock through `date`, which this script replaces by a fixed time per look; each look is [time, row]
describe('how Lemnos reads a lock-wait heartbeat (part_lockwait)', () => {
  const WHAT = 'the heavy lock'
  const wait = (n: number, beat: string | number = 30) =>
    `pending\twaiting for lock: ${n}s on titan${beat === '' ? '' : ` (beat ${beat}s)`}: ${WHAT}`
  const running = 'pending\trunning on titan'
  const looks = (env: Record<string, string>, steps: [number, string][]) => {
    const T = mkdtempSync(join(tmpdir(), 'cijl-'))
    dirs.push(T)
    const script = `RESULTS="${T}"; . "${join(here, 'ci-local/jobs-check.sh')}"
date() { echo "$NOW"; }
${steps.map(([t, row]) => `NOW=${t}; part_lockwait '${row}' "$RESULTS/seen"`).join('\n')}`
    const out = spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', ...env } })
    return out.stdout.trim().split('\n')
  }
  const q = (n: number) => `queued ${n} ${WHAT}`
  // the same words at 1000 and at 1000 + gap: alive or gone
  const gap = (env: Record<string, string>, row: string, gaps: number[]) =>
    looks(env, [[1000, row], ...gaps.map((g): [number, string] => [1000 + g, row])]).slice(1)

  it('the window is the part’s own beat (from its status) plus Lemnos’s poll plus 30 s', () => {
    expect(gap({ CI_PART_POLL: '10' }, wait(5, 30), [70, 71])).toEqual([q(5), 'working'])
    expect(gap({ CI_PART_POLL: '10' }, wait(5, 10), [50, 51])).toEqual([q(5), 'working']) // a part that beats faster
  })
  it('no beat in the words (older text), or one outside 10..300 s: 30 s, and the nearest end', () => {
    expect(gap({ CI_PART_POLL: '10' }, wait(5, ''), [70, 71])).toEqual([q(5), 'working'])
    expect(gap({ CI_PART_POLL: '10' }, wait(5, 100000), [340, 341])).toEqual([q(5), 'working']) // 300
    expect(gap({ CI_PART_POLL: '10' }, wait(5, 1), [50, 51])).toEqual([q(5), 'working']) // 10
    expect(gap({ CI_PART_POLL: '10' }, wait(5, 'x'), [70, 71])).toEqual([q(5), 'working']) // not a number: 30
  })
  it('CI_PART_BEAT_STALE sets it outright, whatever the part says', () => {
    expect(gap({ CI_PART_BEAT_STALE: '5' }, wait(5, 100), [5, 6])).toEqual([q(5), 'working'])
  })
  it('a knob with a leading zero is a decimal number, not a bad octal that quietly ends the reading', () => {
    // 08 is eight: a window of 30 + 8 + 30
    expect(gap({ CI_PART_POLL: '08' }, wait(5, 30), [68, 69])).toEqual([q(5), 'working'])
    expect(gap({ CI_PART_BEAT_STALE: '08' }, wait(5, 30), [8, 9])).toEqual([q(5), 'working'])
  })
  it('the cap counts every wait of the part: two waits of 60% of it are stuck', () => {
    const env = { CI_PART_LOCK_WAIT_MAX: '10' }
    // the first wait ends in "running on" (6 s), the second reaches 5 s: 11 s in all
    expect(
      looks(env, [
        [1000, wait(6)],
        [1001, running],
        [1002, wait(5)],
      ]),
    ).toEqual([q(6), 'working', `stuck 11 ${WHAT}`])
    // a second wait that begins between two looks (its count is lower than the last seen) is a new wait too
    expect(
      looks(env, [
        [1000, wait(6)],
        [1001, wait(2)],
        [1002, wait(5)],
      ]),
    ).toEqual([q(6), q(8), `stuck 11 ${WHAT}`])
    // one wait of 6 s alone is under the cap
    expect(looks(env, [[1000, wait(6)]])).toEqual([q(6)])
  })
  it('the beat is a number of seconds read in decimal: 010 is ten, and the floor is 10 (part_beat_secs)', () => {
    const T = mkdtempSync(join(tmpdir(), 'cijl-'))
    dirs.push(T)
    const sh = (env: Record<string, string>) =>
      spawnSync('bash', ['-c', `RESULTS="${T}"; . "${join(here, 'ci-local/jobs-check.sh')}"; part_beat_secs`], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', ...env },
      }).stdout.trim()
    expect(sh({ CI_PART_BEAT: '010' })).toBe('10')
    expect(sh({})).toBe('30')
  })
})

// ci-local.sh --quick (the push's quick check, CI_PUSH_MODE=quick) and the nightly's lanes (CI_NIGHTLY_LANES=on):
// docs/CI-LOCAL.md, "--quick", and docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)". The real job_quick, with fake pnpm and bun.
describe("ci-local.sh --quick: the push's quick check, local-ci/quick, none of the six", () => {
  const posts = (r: ReturnType<typeof repo>) =>
    readFileSync(r.env.GH_LOG as string, 'utf8')
      .split('\n')
      .filter((l) => l.includes('-X POST'))
  const contexts = (r: ReturnType<typeof repo>) => posts(r).map((l) => /context=(\S+)/.exec(l)?.[1])
  const pnpmCalls = (r: ReturnType<typeof repo>) =>
    r
      .calledLines()
      .filter((l) => l.startsWith('pnpm '))
      .map((l) => l.replace(/ SKIP_BUILD=.*/, ''))

  it("runs job_fast's steps, the mod typecheck, the personal scan and the size budget, and posts only local-ci/quick", async () => {
    const r = repo('QUICK_BASE=abc1234') // the base ci_quick_base finds (a quick or full check that passed; no ci-affected.sh in this clone)
    const run = r.start(['--ref', 'HEAD', '--quick'])
    expect(await run.done, run.out()).toBe(0)
    const calls = pnpmCalls(r)
    expect(calls).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'pnpm check:personal',
      'pnpm typecheck',
      'pnpm typecheck:mod',
      'pnpm lint',
      expect.stringMatching(/^pnpm exec vitest run --project protocol .* --changed abc1234 /),
      'pnpm exec vitest run --retry=0 --project scripts scripts/size-budget.test.ts',
    ])
    // no suite of check's: no bun runner, no kit tests
    expect(r.calledLines().some((l) => l.startsWith('bun '))).toBe(false)
    expect(contexts(r)).toEqual(['local-ci/quick', 'local-ci/quick']) // pending, then the result
    expect(posts(r).at(-1)).toMatch(/state=success .*context=local-ci\/quick .*passed on /)
  })

  it('R1-2: with no base to compare with the quick check runs ALL the unit tests (no --changed), and says so; it never leaves them out', async () => {
    const r = repo()
    const run = r.start(['--ref', 'HEAD', '--quick'])
    expect(await run.done, run.out()).toBe(0)
    const unit = pnpmCalls(r).filter((c) => c.startsWith('pnpm exec vitest run --project protocol'))
    expect(unit).toHaveLength(1)
    expect(unit[0]).not.toContain('--changed')
    expect(unit[0]).toContain('--project mobile')
    expect(r.log('quick')).toContain('the WHOLE unit run')
    expect(r.log('quick')).not.toContain('left out')
  })

  it('R1-2: a red whole unit run fails the quick check (it cannot pass with the tests failing or left out)', async () => {
    const r = repo()
    const run = r.start(['--ref', 'HEAD', '--quick'], { FAIL_ON: 'vitest run --project protocol' })
    expect(await run.done, run.out()).toBe(1)
    expect(posts(r).at(-1)).toMatch(/state=failure .*context=local-ci\/quick /)
  })

  it("R1-2 wiring: plan_skips hands --quick to ci_quick_base (ci-affected.sh quick-base), never to the six jobs' plan", () => {
    const src = readFileSync(join(here, 'ci-local.sh'), 'utf8')
    expect(src).toMatch(/plan_skips\(\) \{[^\n]*\n\s*\[ "\$QUICK" = 0 \] \|\| \{ ci_quick_base; return 0; \}/)
    const m = readFileSync(join(here, 'ci-local/machine.sh'), 'utf8')
    expect(m).toContain('ci-affected.sh" quick-base "$SLUG" "$SHA"')
    expect(m).toMatch(/ci_quick_base\(\) \{\n\s*QUICK_BASE=""/) // anything unreadable leaves it empty: the whole run
  })

  it("takes no heavy lock or mutex: job_quick calls none, and nothing of check's suites runs", async () => {
    const body =
      /\njob_quick\(\) \{[\s\S]*?\n\}\n/.exec(readFileSync(join(here, 'ci-local/jobs-check.sh'), 'utf8'))?.[0] ?? ''
    expect(body).toContain('job_step')
    expect(body).not.toMatch(/ci_mutex|ci_quiet|ci_acquire|ci_gate|heavy-lock|suites_then_audit|wait_for_job/)
    const r = repo()
    const run = r.start(['--ref', 'HEAD', '--quick'])
    expect(await run.done, run.out()).toBe(0)
    expect(readFileSync(join(r.T, 'calls'), 'utf8')).not.toContain('test-parallel')
    expect(run.out()).toContain('jobs: quick')
  })

  it('a red step is a failure of local-ci/quick, the steps after it say NOT RUN, and the run fails', async () => {
    const r = repo()
    const run = r.start(['--ref', 'HEAD', '--quick'], { FAIL_ON: 'lint' })
    expect(await run.done, run.out()).toBe(1)
    expect(posts(r).at(-1)).toMatch(/state=failure .*context=local-ci\/quick /)
    expect(pnpmCalls(r).some((c) => c.includes('size-budget'))).toBe(false)
    expect(r.log('quick')).toContain('NOT RUN: size (lint failed)')
  })

  it('under the nightly it is nightly-ci/quick (never local-ci/)', async () => {
    const r = repo()
    const run = r.start(['--ref', 'HEAD', '--quick'], { CI_NIGHTLY: '1' })
    expect(await run.done, run.out()).toBe(0)
    expect(new Set(contexts(r))).toEqual(new Set(['nightly-ci/quick']))
  })

  it('is its own job: --jobs, --full and a part prefix are refused before anything runs', async () => {
    for (const [args, extra] of [
      [['--quick', '--jobs', 'check'], {}],
      [['--jobs', 'check', '--quick'], {}],
      [['--quick', '--full'], {}],
      [['--full', '--quick'], {}],
      [['--quick'], { CI_STATUS_PREFIX: 'report-ci' }],
    ] as Array<[string[], Record<string, string>]>) {
      const r = repo()
      const run = r.start(['--ref', 'HEAD', ...args], extra)
      expect(await run.done, args.join(' ')).toBe(64)
      expect(existsSync(join(r.T, 'calls')), args.join(' ')).toBe(false) // nothing was run
    }
  })
})

describe("the nightly's lanes in ci-local.sh (CI_NIGHTLY_LANES=on)", () => {
  it("the Linux lane's two jobs post nightly-ci/report-linux and nightly-ci/report-check (report-only copies)", async () => {
    const r = repo('job_linux() { :; }\njob_check() { :; }')
    const run = r.start(['--ref', 'HEAD', '--full', '--jobs', 'linux'], {
      CI_STATUS_PREFIX: 'report-ci',
      CI_NIGHTLY: '1',
      CI_NIGHTLY_LANES: 'on',
    })
    expect(await run.done, run.out()).toBe(0)
    const c = readFileSync(r.env.GH_LOG as string, 'utf8')
    expect(c).toContain('context=nightly-ci/report-linux ')
    expect(c).not.toContain('context=local-ci/')
    const r2 = repo('job_linux() { :; }\njob_check() { :; }')
    const run2 = r2.start(['--ref', 'HEAD', '--full', '--jobs', 'check'], {
      CI_STATUS_PREFIX: 'report-ci',
      CI_NIGHTLY: '1',
      CI_NIGHTLY_LANES: 'on',
    })
    expect(await run2.done, run2.out()).toBe(0)
    const c2 = readFileSync(r2.env.GH_LOG as string, 'utf8')
    expect(c2).toContain('context=nightly-ci/report-check ')
    expect(c2).not.toContain('context=nightly-ci/check ')
  })

  it('the release dry-run switch reaches a job (the desktop job runs apps/desktop/scripts/ci.sh in that environment)', async () => {
    // a child process, as a job's tests are: it sees only what is exported
    const r = repo('job_x() { echo "dry=$(bash -c \'echo "${TALOS_RELEASE_DRYRUN:-}"\')" >> "$1"; }')
    const run = r.start(['--ref', 'HEAD', '--no-status', '--jobs', 'x'], { TALOS_RELEASE_DRYRUN: '1' })
    expect(await run.done, run.out()).toBe(0)
    expect(r.log('x')).toContain('dry=1')
    // and CI_NIGHTLY_LANES itself is the script's, never a job's
    const q = repo('job_x() { echo "lanes=$(bash -c \'echo "${CI_NIGHTLY_LANES:-}"\')" >> "$1"; }')
    const run2 = q.start(['--ref', 'HEAD', '--no-status', '--jobs', 'x'], { CI_NIGHTLY_LANES: 'on', CI_NIGHTLY: '1' })
    expect(await run2.done, run2.out()).toBe(0)
    expect(q.log('x', 'nightly')).toContain('lanes=\n')
  })

  it('one start line and one end line per lane in the nightly log, with the result and the seconds', async () => {
    const r = repo('job_a() { :; }\njob_b() { return 1; }')
    const run = r.start(['--ref', 'HEAD', '--no-status', '--full', '--jobs', 'a,b'], {
      CI_NIGHTLY: '1',
      CI_NIGHTLY_LANES: 'on',
    })
    expect(await run.done, run.out()).toBe(1)
    const lines = readFileSync(join(r.home, '.cache/talos-ci/logs/nightly/lanes.log'), 'utf8').trim().split('\n')
    const lane = (n: string) => lines.filter((l) => l.includes(` lane=${n} `))
    expect(lane('a')[0]).toMatch(/^\S+ lane=a start where=\S+ sha=\w+$/)
    expect(lane('a')[1]).toMatch(/^\S+ lane=a end rc=0 secs=\d+ where=\S+ sha=\w+$/)
    expect(lane('a')).toHaveLength(2)
    expect(lane('b')).toHaveLength(2)
    expect(lines.filter((l) => l.includes(' lane=b end rc=1 '))).toHaveLength(1)
    expect(lines).toHaveLength(4)
    for (const l of lines) expect(l).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ lane=/)
  })

  it('unarmed (the variable unset, or not the nightly), no lane log is written', async () => {
    for (const extra of [
      { CI_NIGHTLY: '1' },
      { CI_NIGHTLY_LANES: 'on' },
      { CI_NIGHTLY: '1', CI_NIGHTLY_LANES: 'off' },
    ]) {
      const r = repo('job_a() { :; }')
      const run = r.start(['--ref', 'HEAD', '--no-status', '--jobs', 'a'], extra)
      expect(await run.done, run.out()).toBe(0)
      for (const d of ['', 'nightly'])
        expect(existsSync(join(r.home, '.cache/talos-ci/logs', d, 'lanes.log')), JSON.stringify(extra)).toBe(false)
    }
  })
})
