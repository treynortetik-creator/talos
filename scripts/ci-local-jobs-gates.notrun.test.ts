// Part of what was ci-local-jobs-gates.test.ts (helpers: ci-local-jobs-gates-helpers.ts).
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dirs, here, repo } from './ci-local-jobs-gates-helpers'
import { fixtureGitEnv } from './harness-path'

// The gate's result reused (scripts/ci-local/jobs-check.sh, reuse_gate_step; gate.sh writes the record, rec_end). A whole bridge suite
// that passed in the gate on exactly this commit stands in for CI's two bridge steps; everything else about the run is as ever.
describe("the gate's result for the whole bridge suite, reused by the CI run of the same commit", () => {
  const BUN_CMD = 'bun run scripts/test-parallel.ts'
  // The real clock, not Date.now(): the hostile nightly shifts JavaScript's Date by 30 days but not the shell's `date`, which is what
  // reuse_gate_step compares a record's `at` with. A record stamped from the shifted Date is "from the future" to it (44 tests red).
  const NOW = () => Math.floor((performance.timeOrigin + performance.now()) / 1000)
  const hostName = execFileSync('hostname', ['-s'], { encoding: 'utf8' }).trim()
  const sha256 = (v: string) => createHash('sha256').update(v).digest('hex')
  type Over = Record<string, string | null>
  /**
   * The record gate.sh would have written for `sha` (rec_end), under <cache>/gate-results: `over` replaces a field (null leaves it
   * out), `env` the knobs it saw (name -> value), `partial` leaves out its last line.
   */
  const writeRecord = (
    cache: string,
    sha: string,
    tree: string,
    over: Over = {},
    opts: { env?: Record<string, string>; partial?: boolean; mode?: number; step?: string } = {},
  ) => {
    const step = opts.step ?? 'bun-all'
    const fields: Over = {
      step,
      cmd: BUN_CMD,
      sha,
      tree,
      gate: '20261124T120000Z-4242',
      at: String(NOW() - 60),
      machine: hostName,
      uid: String(process.getuid?.()),
      ci: 'true', // the gate ran the suite with CI=true, as the runner has it
      time_factor: '1',
      heavy_slots: '',
      bun: 'none',
      ...over,
    }
    const dir = join(cache, 'gate-results', sha)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(join(cache, 'gate-results'), 0o700)
    chmodSync(dir, 0o700)
    const lines = [
      'talos-gate-result v1',
      ...Object.entries(fields).flatMap(([k, v]) => (v === null ? [] : [`${k}=${v}`])),
      ...Object.entries(opts.env ?? {}).map(([k, v]) => `env.${k}=${sha256(v)}`),
      ...(opts.partial ? [] : ['end']),
    ]
    const f = join(dir, step)
    writeFileSync(f, `${lines.join('\n')}\n`, { mode: 0o600 })
    chmodSync(f, opts.mode ?? 0o600)
    return f
  }

  describe('reuse_gate_step, the decision (jobs-check.sh sourced alone, in a one-commit repo)', () => {
    function fixture() {
      const T = mkdtempSync(join(tmpdir(), 'reuse-'))
      dirs.push(T)
      const git = (...a: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
          cwd: join(T, 'wt'),
          encoding: 'utf8',
          env: fixtureGitEnv(T),
        }).trim()
      mkdirSync(join(T, 'wt'))
      git('init', '-q', '-b', 'main')
      writeFileSync(join(T, 'wt/a.txt'), 'a\n')
      git('add', '-A')
      git('commit', '-qm', 'a')
      const sha = git('rev-parse', 'HEAD')
      const tree = git('rev-parse', 'HEAD^{tree}')
      const cache = join(T, 'cache')
      mkdirSync(cache)
      const reused = join(T, 'job.reused') // beside the flake file the job is given: the file reuse_gate_step writes to
      /** reuse_gate_step bun-all <cmd> <step>, with `vars` set as shell variables first; its exit code and what it said */
      const probe = (
        vars: Record<string, string> = {},
        env: Record<string, string> = {},
        cmd = BUN_CMD,
        id = 'bun-all',
      ) => {
        const sets = Object.entries({
          CACHE: cache,
          SHA: sha,
          FULL: '0',
          RUN_BUN: 'none',
          WHERE: 'testbox',
          REUSE_FIRST_RUN: '1',
          CI_FLAKE_FILE: join(T, 'job.flaky'),
          ...vars,
        })
          .map(([k, v]) => `${k}='${v}'`)
          .join('; ')
        const r = spawnSync(
          'bash',
          [
            '-c',
            `${sets}; . "${join(here, 'ci-local/jobs-check.sh')}"; reuse_gate_step ${id} "$1" step_bun_rest`,
            'probe',
            cmd,
          ],
          { cwd: join(T, 'wt'), env: { PATH: process.env.PATH ?? '', HOME: T, CI: 'true', ...env }, encoding: 'utf8' },
        )
        return {
          code: r.status,
          said: `${r.stdout}${r.stderr}`,
          reused: existsSync(reused) ? readFileSync(reused, 'utf8') : '',
        }
      }
      return { T, git, sha, tree, cache, probe }
    }

    const zeros = '0'.repeat(40)
    const doubts: Array<[string, Over, string, { partial?: boolean }?]> = [
      ['a different tree', { tree: zeros }, 'tree'],
      ['another commit', { sha: zeros }, 'commit'],
      ['a partial record (no last line)', {}, 'partial', { partial: true }],
      ['a record older than a day', { at: String(NOW() - 90_000) }, 'older'],
      ['a record from the future', { at: String(NOW() + 3_600) }, 'older'],
      ['a record with no time', { at: null }, 'lacks'],
      ['another command (the bridge suite run with other options)', { cmd: `${BUN_CMD} --jobs 1` }, 'command'],
      ['another step', { step: 'vitest-all' }, 'step'],
      ['another machine', { machine: 'some-other-box' }, 'machine'],
      ['another user', { uid: String((process.getuid?.() ?? 0) + 1) }, 'user'],
      ['another CI variable (the gate ran it without CI)', { ci: '' }, 'ci variable'],
      ['another time factor (the tests had longer budgets)', { time_factor: '3' }, 'time factor'],
      ['another number of heavy slots', { heavy_slots: '7' }, 'heavy slots'],
      ['another bun', { bun: '9.9.9' }, 'bun'],
      ['a key twice', {}, 'twice'], // (made below: the record gets a second tree line)
    ]
    it.each(doubts)('%s: runs normally, says why', (_name, over, why, opts) => {
      const f = fixture()
      const file = writeRecord(f.cache, f.sha, f.tree, over, opts)
      if (why === 'twice') writeFileSync(file, readFileSync(file, 'utf8').replace('end\n', 'tree=x\nend\n'))
      const r = f.probe()
      expect(r.code, r.said).toBe(1)
      expect(r.said).toContain("not reusing the gate's result for bun-all")
      expect(r.said.toLowerCase()).toContain(why)
      expect(r.reused).toBe('')
    })

    it("a record written after the run began is not the gate's (the commit's own install scripts run after it): no reuse", () => {
      const f = fixture()
      writeRecord(f.cache, f.sha, f.tree)
      const r = f.probe({ T_SLOT: String(NOW() - 100) })
      expect(r.code, r.said).toBe(1)
      expect(r.said).toContain('written after this run began')
      expect(f.probe({ T_SLOT: String(NOW() + 100) }).code).toBe(0)
    })

    it('the checkout the step runs in must be the commit: another HEAD, no reuse', () => {
      const f = fixture()
      writeRecord(f.cache, f.sha, f.tree)
      writeFileSync(join(f.T, 'wt/b.txt'), 'b\n')
      f.git('add', '-A')
      f.git('commit', '-qm', 'b')
      const r = f.probe()
      expect(r.code, r.said).toBe(1)
      expect(r.said).toContain('checkout')
    })
  })

  const baseRepo = repo
  describe('the check job of a real ci-local.sh run', () => {
    // A run reuses the gate's result only when the knobs in its environment (TALOS_*, BUN_*, NODE_OPTIONS, TZ: jobs-check.sh,
    // reuse_env_now) are the record's. The record here has none, so a run of these tests must have none either: a builder's shell
    // with BUN_ENABLE_CRASH_REPORTING in it made the first test fail (the environment is meant to be hermetic, jobs-check.sh).
    const IGNORED = new Set(
      'TALOS_MACHINE TALOS_HELD_LOCKS TALOS_HEAVY_SLOT TALOS_TEST_TMUX_PREFIX TALOS_SHARED_LOCK_HELD TALOS_CI_SLOT_RUN TALOS_CI_NESTED TALOS_TEST_JUNIT_DIR TALOS_TEST_TIME_FACTOR BUN_INSTALL BUN_INSTALL_CACHE_DIR'.split(
        ' ',
      ),
    )
    const repo = () => {
      const r = baseRepo()
      for (const k of Object.keys(r.env))
        if (/^(TALOS_|BUN_)|^(NODE_OPTIONS|TZ)$/.test(k) && !IGNORED.has(k)) delete (r.env as Record<string, string>)[k]
      return r
    }
    const CI = { CI: 'true' } // the runner's own
    type Repo = ReturnType<typeof repo>
    const bunRuns = (r: Repo) =>
      r.calledLines().filter((l) => l.startsWith('bun run apps/bridge/scripts/test-parallel.ts'))
    const cache = (r: Repo) => join(r.home, '.cache/talos-ci')
    // The record carries the time factor the gate ran at, and the run compares it with the one in its own environment (jobs-check.sh,
    // reuse_gate_step). A run under gate.sh on a machine with 4 cores or fewer (Titan) has TALOS_TEST_TIME_FACTOR=3 there, and a
    // record that always said 1 was never reused (both tests below failed on Titan at f5bbbb3ee): the record says the ambient factor.
    const ambientFactor = (() => {
      const n = process.env.TALOS_TEST_TIME_FACTOR ?? ''
      return /^[0-9]+(\.[0-9]+)?$/.test(n) && Number(n) >= 1 ? String(Number(n)) : '1'
    })()
    const record = (r: Repo, over: Over = {}) =>
      writeRecord(cache(r), r.git(r.clone, 'rev-parse', 'HEAD'), r.git(r.clone, 'rev-parse', 'HEAD^{tree}'), {
        time_factor: ambientFactor,
        ...over,
      })
    const lastRow = (r: Repo) =>
      (
        readFileSync(join(cache(r), 'logs/timings.tsv'), 'utf8')
          .trim()
          .split('\n')
          .pop() as string
      ).split('\t')

    it('a record for the commit: neither bridge step runs, every other step does, and the run says so in its log, output, status and timings', async () => {
      const r = repo()
      record(r)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], CI)
      expect(await run.done, run.out()).toBe(0)
      expect(bunRuns(r), run.out()).toEqual([])
      const ran = r.calledLines().join('\n')
      for (const step of ['typecheck ', 'lint', 'test --maxWorkers', 'test:contract', 'notices:check'])
        expect(ran).toContain(step)
      const log = r.log('check')
      expect(log.match(/reused the gate's result for bun-all \(gate 20261124T120000Z-4242, /g)).toHaveLength(2)
      expect(log).toContain('in place of step_bun_schedules')
      expect(log).toContain('in place of step_bun_rest')
      expect(run.out()).toMatch(
        /~ check: reused the gate's result for bun-all \(gate 20261124T120000Z-4242, \S+\) in place of step_bun_/,
      )
      expect(readFileSync(r.env.GH_LOG, 'utf8')).toMatch(
        /passed on \S+ in \d+s, reused the gate's bun-all \(rest\+schedules; gate 20261124T120000Z-4242\)/,
      )
      expect(lastRow(r).slice(12)).toEqual(['reused=check:bun-all'])
      // the per-test file says whose tests are not in it: the shadow compare reads the bridge suite as not run here
      expect(ran).toMatch(/ci-test-results\.ts .* bridge-shard-1:gate bridge-shard-2:gate/)
    })
  })
})
