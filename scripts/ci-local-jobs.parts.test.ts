// Part of what was ci-local-jobs.test.ts (helpers: ci-local-jobs-helpers.ts).
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { killGroup } from '../packages/testkit/src/pid-guard.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { here, live, repo, tryLog } from './ci-local-jobs-helpers'
import { waitForFile } from './wait-loop.ts'

describe('check folds in its parts from other machines (docs/CI-MACHINES.md, "check in three places")', () => {
  // A fake GitHub: the commit's full status list from $HOME/rows ("context, state, link, description"), the run's jobs from
  // $HOME/jobs ("name, status"); posts are written down.
  const GH = `case "$1" in repo) echo owner/repo; exit 0 ;; esac
echo "$*" >> "$GH_LOG"
case "$*" in *"-X POST"*) exit 0 ;; *"/statuses?"*) cat "$HOME/rows" 2>/dev/null ;; *"/jobs"*) cat "$HOME/jobs" 2>/dev/null ;; esac
exit 0`
  const A = 'https://example.test/runs/9/attempts/1#'
  const ALL_REMOTE = 'bridge-shard-1:delphi vitest:delphi bridge-shard-2:cyclops'
  const env = (parts: string, wait = '30') => ({
    CI_ATTEMPT_URL: A,
    CI_STATUS_URL: `${A}lemnos`,
    CI_RUN_ID: '9',
    CI_REMOTE_PARTS: parts,
    CI_PART_POLL: '0.2',
    CI_PART_WAIT: wait,
  })
  const setup = (rows: string[], jobs: string[], inject = '', tools: Record<string, string> = {}) => {
    const r = repo(inject, { gh: GH, ...tools })
    writeFileSync(join(r.clone, 'apps/bridge/scripts/test-parallel.ts'), '// knows --shard K/N\n')
    r.git(r.clone, 'commit', '-qam', 'runner with --shard')
    writeFileSync(join(r.home, 'rows'), rows.length ? `${rows.join('\n')}\n` : '')
    writeFileSync(join(r.home, 'jobs'), jobs.length ? `${jobs.join('\n')}\n` : '')
    return r
  }
  const pass = (part: string, m: string) => `ci-part/${part}\tsuccess\t${A}${m}\tpassed on ${m} in 60s`
  const fail = (part: string, m: string) => `ci-part/${part}\tfailure\t${A}${m}\tfailed on ${m}`
  const rest = (r: ReturnType<typeof repo>) =>
    r.calledLines().filter((l) => l.startsWith('bun run apps/bridge/scripts/test-parallel.ts') && l.includes('--skip'))
  const vitest = (r: ReturnType<typeof repo>) => r.calledLines().filter((l) => l.startsWith('pnpm test --maxWorkers'))
  const checkPosts = (r: ReturnType<typeof repo>) =>
    readFileSync(r.env.GH_LOG as string, 'utf8')
      .split('\n')
      .filter((l) => l.includes('-X POST') && l.includes('context=local-ci/check ') && !l.includes('state=pending'))

  it('all three parts answered green: check runs neither the rest files nor Vitest itself, and says where they ran', async () => {
    const r = setup(
      [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), pass('bridge-shard-2', 'cyclops')],
      ['delphi\tcompleted', 'cyclops\tcompleted'],
    )
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE))
    expect(await run.done, run.out()).toBe(0)
    expect(rest(r)).toEqual([])
    expect(vitest(r)).toEqual([])
    expect(checkPosts(r)).toEqual([
      expect.stringMatching(
        /state=success .*description=passed on \S+ in \d+s \(shard 1 and vitest on delphi, shard 2 on cyclops\)/,
      ),
    ])
  })

  it('a machine that never picked its job up: its part runs here at the first look, and the text says so', async () => {
    const r = setup(
      [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi')],
      ['delphi\tcompleted', 'cyclops\tqueued'],
    )
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE))
    expect(await run.done, run.out()).toBe(0)
    expect(rest(r)).toEqual([expect.stringMatching(/--skip test\/schedules\/ --shard 2\/2 /)])
    expect(vitest(r)).toEqual([])
    expect(checkPosts(r)).toEqual([
      expect.stringMatching(/state=success .*\(shard 1 and vitest on delphi, shard 2 here: cyclops did not answer\)/),
    ])
  })

  it('the shard job in the nightly gets TALOS_RACE_DENSE=1 on its shard line (the nightly runs no remote parts, so it is its own job)', async () => {
    const bun = '[ "$1" = --version ] && { echo 1.4.4; exit 0; }\necho "bun $* DENSE=${TALOS_RACE_DENSE:-}" >> "$CALLS"'
    const shard = async (extra: Record<string, string>) => {
      const r = setup([], [], '', { bun })
      const run = r.start(['--ref', 'HEAD', '--no-status', '--jobs', 'bridge-shard-2'], {
        CI_STATUS_PREFIX: 'ci-part',
        ...extra,
      })
      expect(await run.done, run.out()).toBe(0)
      return r.calledLines().filter((l) => l.includes('test-parallel.ts') && l.includes('--shard 2/2'))
    }
    const night = await shard({ CI_NIGHTLY: '1' })
    expect(night.length).toBeGreaterThan(0)
    for (const l of night) expect(l).toMatch(/DENSE=1$/)
    const push = await shard({ TALOS_RACE_DENSE: '1' }) // a push run: an inherited 1 is emptied
    expect(push.length).toBeGreaterThan(0)
    for (const l of push) expect(l).toMatch(/DENSE=$/)
  })

  // A part machine that lacks a tool its pile needs refuses the part: `error` under its own link, nothing more. Whatever its job
  // then does (ends green or red, or is still finishing), Lemnos takes that pile at once, and check's verdict is Lemnos's.
  describe("a part refused for a missing tool (error, its own link) is taken here at once; the verdict is Lemnos's", () => {
    const refused = (part: string, m: string) =>
      `ci-part/${part}\terror\t${A}${m}\t${part} needs tmux 3.2+, which ${m} does not have; it runs on Lemnos`
    for (const job of ['completed', 'in_progress'])
      it(`its job ${job}: shard 2 runs here at the first look, never waits out CI_PART_WAIT, and check is green`, async () => {
        const r = setup(
          [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), refused('bridge-shard-2', 'cyclops')],
          ['delphi\tcompleted', `cyclops\t${job}`],
        )
        // an hour's wait: a run that waited would hit the test's own timeout, whatever the load
        const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE, '3600'))
        expect(await run.done, run.out()).toBe(0)
        expect(rest(r)).toEqual([expect.stringMatching(/--skip test\/schedules\/ --shard 2\/2 /)])
        expect(checkPosts(r)).toEqual([expect.stringMatching(/state=success .*shard 2 here/)])
      })
    it("an error under another link (Lemnos's own, another machine's) is no refusal: the working part is waited for", async () => {
      for (const link of ['lemnos', 'delphi']) {
        const r = setup(
          [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), refused('bridge-shard-2', link)],
          ['delphi\tcompleted', 'cyclops\tin_progress'],
        )
        const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE, '2'))
        expect(await run.done, run.out()).toBe(0)
        // waited for cyclops (still working), then took it at CI_PART_WAIT: not taken at once as a refusal
        expect(r.log('check'), link).toContain('no answer within 2s')
      }
    })

    it("Lemnos runs a pile with the plan's pile list, the same one the part machines got", async () => {
      const r = setup(
        [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), refused('bridge-shard-2', 'cyclops')],
        ['delphi\tcompleted', 'cyclops\tcompleted'],
      )
      writeFileSync(join(r.clone, 'apps/bridge/scripts/test-parallel.ts'), '// knows --shard K/N and --pile-tools\n')
      r.git(r.clone, 'commit', '-qam', 'runner with --pile-tools')
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...env(ALL_REMOTE), CI_SHARD_TOOLS: 'tmux|' })
      expect(await run.done, run.out()).toBe(0)
      expect(rest(r)).toEqual([expect.stringMatching(/--shard 2\/2 --pile-tools tmux\|/)])
    })

    it('Lemnos runs the refused pile and it fails: check is red, from Lemnos, not from the refusal', async () => {
      const r = setup(
        [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), refused('bridge-shard-2', 'cyclops')],
        ['delphi\tcompleted', 'cyclops\tcompleted'],
      )
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...env(ALL_REMOTE), FAIL_ON: '--shard 2/2' })
      expect(await run.done).toBe(1)
      expect(checkPosts(r)).toEqual([expect.stringMatching(/state=failure /)])
      expect(checkPosts(r).join('\n')).not.toContain('needs tmux')
    })
  })

  // A red quiet suite on Lemnos: a push run stops there and says which parts it never ran or read, one `NOT RUN:` line each; a
  // hostile run goes on to the parts and still fails check.
  describe('a red quiet suite and the parts', () => {
    const answered = () =>
      setup(
        [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), pass('bridge-shard-2', 'cyclops')],
        ['delphi\tcompleted', 'cyclops\tcompleted'],
      )
    const notRun = (log: string) => log.split('\n').filter((l) => l.startsWith('NOT RUN: '))
    const why = 'step_contract, step_bun_schedules, step_chronos or step_sandbox_workers failed'

    it('a push run: every part is NOT RUN, those on another machine say so, and nothing of them is read', async () => {
      const r = answered()
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...env(ALL_REMOTE), FAIL_ON: 'test:contract' })
      expect(await run.done, run.out()).toBe(1)
      expect(notRun(r.log('check'))).toEqual([
        'NOT RUN: step_bun_schedules (step_contract failed)',
        `NOT RUN: step_corepack_install (${why})`,
        `NOT RUN: bridge-shard-1 (${why}; it runs on delphi and its result is not read here)`,
        `NOT RUN: bridge-shard-2 (${why}; it runs on cyclops and its result is not read here)`,
        `NOT RUN: vitest (${why}; it runs on delphi and its result is not read here)`,
      ])
      expect(rest(r)).toEqual([])
    })

    it('a red quick gate with parts configured: the parts that run elsewhere are named as parts, never as step_vitest or step_bun_rest', async () => {
      const r = answered()
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...env(ALL_REMOTE), FAIL_ON: 'lint' })
      expect(await run.done, run.out()).toBe(1)
      const why = 'pnpm lint failed'
      expect(notRun(r.log('check'))).toEqual([
        `NOT RUN: notices:check (${why})`,
        `NOT RUN: step_contract (${why})`,
        `NOT RUN: step_bun_schedules (${why})`,
        `NOT RUN: step_chronos (${why})`,
        `NOT RUN: step_sandbox_workers (${why})`,
        `NOT RUN: step_corepack_install (${why})`,
        `NOT RUN: bridge-shard-1 (${why}; it runs on delphi and its result is not read here)`,
        `NOT RUN: bridge-shard-2 (${why}; it runs on cyclops and its result is not read here)`,
        `NOT RUN: vitest (${why}; it runs on delphi and its result is not read here)`,
        `NOT RUN: audit (${why})`,
      ])
    })

    it('the quiet lock not had in time: the quiet steps, the corepack step and every part are NOT RUN, with no second wait, hostile or not', async () => {
      for (const hostile of ['', '1']) {
        const r = setup(
          [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), pass('bridge-shard-2', 'cyclops')],
          ['delphi\tcompleted', 'cyclops\tcompleted'],
          'eval "orig_$(declare -f ci_mutex_all)"\nci_mutex_all() { [ "$3" = quiet_and_parts ] && return 1; orig_ci_mutex_all "$@"; }',
        )
        const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...env(ALL_REMOTE), CI_HOSTILE: hostile })
        await run.done
        const why = 'the suites lock was not had in time'
        expect(notRun(r.log('check', hostile ? 'hostile' : ''))).toEqual([
          `NOT RUN: step_contract (${why})`,
          `NOT RUN: step_bun_schedules (${why})`,
          `NOT RUN: step_chronos (${why})`,
          `NOT RUN: step_sandbox_workers (${why})`,
          `NOT RUN: step_corepack_install (${why})`,
          `NOT RUN: bridge-shard-1 (${why}; it runs on delphi and its result is not read here)`,
          `NOT RUN: bridge-shard-2 (${why}; it runs on cyclops and its result is not read here)`,
          `NOT RUN: vitest (${why}; it runs on delphi and its result is not read here)`,
        ])
        expect(rest(r), hostile).toEqual([]) // nothing was taken here
      }
    })

    it('the second look: the suites lock not had in time for the parts taken late names those parts NOT RUN', async () => {
      const r = setup(
        [pass('bridge-shard-1', 'delphi'), pass('bridge-shard-2', 'cyclops')],
        ['delphi\tin_progress', 'cyclops\tcompleted'],
        'eval "orig_$(declare -f ci_mutex)"\nci_mutex() { [ "$3" = parts_here ] && return 1; orig_ci_mutex "$@"; }',
      )
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE, '1'))
      expect(await run.done, run.out()).toBe(1)
      // vitest never answered (its machine still works), was taken late, and its lock was not had: it never ran here
      expect(notRun(r.log('check'))).toEqual(['NOT RUN: vitest (the suites lock was not had in time)'])
    })

    it('a hostile run: the parts are looked at (here or read from their machines), nothing is NOT RUN, check is red', async () => {
      const r = setup(
        [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi')].map((l) =>
          l.replace('ci-part/', 'hostile-ci/part-'),
        ), // a hostile run's own contexts
        ['delphi\tcompleted', 'cyclops\tqueued'],
      )
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], {
        ...env(ALL_REMOTE),
        FAIL_ON: 'test:contract',
        CI_HOSTILE: '1',
      })
      expect(await run.done, run.out()).toBe(1)
      expect(notRun(r.log('check', 'hostile'))).toEqual([]) // a hostile run's own log folder
      // shard 2's machine never picked it up: it ran here, after the red quiet suite
      expect(rest(r)).toEqual([expect.stringMatching(/--skip test\/schedules\/ --shard 2\/2 /)])
      expect(r.log('check', 'hostile')).toContain('+ step_corepack_install')
    })
  })

  it('a part that failed on its machine fails check, with the part and the machine in the text', async () => {
    const r = setup(
      [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), fail('bridge-shard-2', 'cyclops')],
      ['delphi\tcompleted', 'cyclops\tcompleted'],
    )
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE))
    expect(await run.done).toBe(1)
    expect(checkPosts(r)).toEqual([
      expect.stringMatching(/state=failure .*description=bridge shard 2 failed on cyclops; see its run/),
    ])
  })

  // The commit's status list is read once per poll, whatever the number of parts: polling many parts at a 30 s tick must not
  // spend GitHub's rate limit per part (it ran out once from polling)
  for (const parts of ['vitest:delphi', ALL_REMOTE])
    it(`one status read per poll with ${parts.split(' ').length} part(s) working`, async () => {
      const r = setup([], ['delphi\tin_progress', 'cyclops\tin_progress'])
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(parts, '3'))
      expect(await run.done, run.out()).toBe(0)
      // Each poll reads the run's jobs once: the status reads are one per poll, plus the run's own seven, whatever the parts.
      // Those seven: before posting pending, one per job (check, and the report-ci/fast that comes with it); right before each
      // job's final post, one per job; one for check's parts right before check is posted; and two for the settle step's note
      // that this attempt stood aside (docs/CI-MACHINES.md): one when the run starts, one right before check's pass or failure.
      const log = readFileSync(r.env.GH_LOG as string, 'utf8').split('\n')
      const polls = log.filter((l) => l.includes('/actions/runs/9/jobs')).length
      const statusReads = log.filter((l) => l.includes('/statuses?')).length
      expect(polls).toBeGreaterThanOrEqual(3)
      expect(statusReads).toBe(polls + 7)
    })

  it('a part still working after CI_PART_WAIT is taken: it runs here, after the wait', async () => {
    const r = setup(
      [pass('bridge-shard-1', 'delphi'), pass('bridge-shard-2', 'cyclops')],
      ['delphi\tin_progress', 'cyclops\tcompleted'],
    )
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE, '1'))
    expect(await run.done, run.out()).toBe(0)
    expect(rest(r)).toEqual([])
    expect(vitest(r)).toHaveLength(1)
    expect(checkPosts(r)).toEqual([expect.stringMatching(/state=success .*vitest here: delphi did not answer/)])
  })

  // A part queued for a lock on its own machine (docs/CI-MACHINES.md, "A part queued for a lock"): its pending status says
  // "waiting for lock: <n>s ..." and the words change at each beat, so a test changes them once per poll of the main shell (each
  // poll reads the run's jobs once: the event to wait on), never on a timer.
  describe('a bridge shard queued for a lock on its own machine', () => {
    const WHAT = 'the heavy lock, which the other WSL distro holds'
    const waiting = (n: number) =>
      `ci-part/bridge-shard-2\tpending\t${A}cyclops\twaiting for lock: ${n}s on cyclops (beat 30s): ${WHAT}`
    const others = [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi')]
    const jobs = ['delphi\tcompleted', 'cyclops\tin_progress']
    const ghLines = (r: ReturnType<typeof repo>) =>
      existsSync(r.env.GH_LOG as string) ? readFileSync(r.env.GH_LOG as string, 'utf8').split('\n') : []
    const polls = (r: ReturnType<typeof repo>) => ghLines(r).filter((l) => l.includes('/actions/runs/9/jobs')).length
    // whole or not at all: the fake gh reads the file at any moment, and an empty read in the middle of a rewrite is a poll with no
    // waiting row (a part "working", which a wait of a second cannot afford)
    const setRows = (r: ReturnType<typeof repo>, rows: string[]) => {
      writeFileSync(join(r.home, 'rows.tmp'), `${rows.join('\n')}\n`)
      renameSync(join(r.home, 'rows.tmp'), join(r.home, 'rows'))
    }
    /** One beat per poll of the main shell, `count` of them (it stops at once if the run has ended: the caller's check then fails). */
    async function beats(
      r: ReturnType<typeof repo>,
      run: { done: Promise<number> },
      count: number,
      rowsAt = (n: number) => [...others, waiting(n)],
    ) {
      let over = false
      void run.done.then(() => {
        over = true
      })
      const base = polls(r)
      for (let i = 0; i < count && !over; i++) {
        await vi.waitUntil(() => over || polls(r) > base + i, { timeout: scaled(30_000), interval: 25 })
        setRows(r, rowsAt(i + 1))
      }
    }
    // A wait of 1 s against real-time polls: with every look "queued" the wait can never run out (its queued seconds are added at each look),
    // but ONE look that is not (a heartbeat read as stale because the test or the machine was slow to change the words, an empty read)
    // costs the whole gap since the last look, 1 s or more. So the window for a stale heartbeat is far wider than any load: the staleness
    // itself is tested on its own (the cases with CI_PART_BEAT_STALE 1, and part_lockwait's, with a clock of their own)
    const queued = { ...env(ALL_REMOTE, '1'), CI_PART_BEAT_STALE: '60' }

    it('a fresh heartbeat holds CI_PART_WAIT: not taken while it beats, and its answer is folded', async () => {
      const r = setup([...others, waiting(1)], jobs)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], queued)
      await beats(r, run, 6)
      expect(r.log('check')).not.toContain('taking')
      setRows(r, [...others, pass('bridge-shard-2', 'cyclops'), waiting(7)])
      expect(await run.done, run.out()).toBe(0)
      expect(rest(r)).toEqual([])
      expect(checkPosts(r)).toEqual([expect.stringMatching(/state=success .*shard 2 on cyclops/)])
    })

    it('stuck past CI_PART_LOCK_WAIT_MAX: taken here, and the log names the lock wait and the machine', async () => {
      const r = setup([...others, waiting(10)], jobs)
      // an hour's answer wait: only the lock-wait cap can end this before the test's own timeout
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], {
        ...env(ALL_REMOTE, '3600'),
        CI_PART_LOCK_WAIT_MAX: '3',
      })
      expect(await run.done, run.out()).toBe(0)
      expect(r.log('check')).toContain(
        `taking bridge-shard-2: waiting for a lock on cyclops for 10s in all, over its queue cap (3s): ${WHAT}`,
      )
      expect(rest(r)).toEqual([expect.stringMatching(/--shard 2\/2 /)])
      expect(checkPosts(r)).toEqual([expect.stringMatching(/state=success .*shard 2 here: cyclops did not answer/)])
    })

    // Two shards on other machines: each has its own wait, and a queued one's time is its own (not the other's)
    const waiting1 = (n: number) =>
      `ci-part/bridge-shard-1\tpending\t${A}delphi\twaiting for lock: ${n}s on delphi (beat 30s): ${WHAT}`
    const vitestPass = pass('vitest', 'delphi')
    const bothJobs = ['delphi\tin_progress', 'cyclops\tin_progress']

    it('shard 1 hung, shard 2 queued: shard 1 is taken at CI_PART_WAIT, shard 2 is not (its queue is not counted)', async () => {
      const r = setup([vitestPass, waiting(1)], bothJobs)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], queued)
      await beats(r, run, 6, (n) => [vitestPass, waiting(n)])
      expect(r.log('check')).not.toContain('taking bridge-shard-2')
      setRows(r, [vitestPass, pass('bridge-shard-2', 'cyclops'), waiting(7)])
      expect(await run.done, run.out()).toBe(0)
      expect(rest(r)).toEqual([expect.stringMatching(/--shard 1\/2 /)])
      expect(checkPosts(r)).toEqual([expect.stringMatching(/state=success .*shard 1 here: delphi did not answer/)])
      expect(checkPosts(r).join('\n')).not.toContain('shard 2 here')
    })

    it('shard 1 queued, shard 2 hung: shard 2 is taken at its own CI_PART_WAIT, not after shard 1’s queue', async () => {
      const r = setup([vitestPass, waiting1(1)], bothJobs)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], queued)
      await beats(r, run, 6, (n) => [vitestPass, waiting1(n)])
      // both answer late: shard 2 after its own wait is over (1 s), though shard 1's queue went on for five more
      setRows(r, [vitestPass, pass('bridge-shard-1', 'delphi'), pass('bridge-shard-2', 'cyclops'), waiting1(7)])
      expect(await run.done, run.out()).toBe(0)
      expect(rest(r)).toEqual([expect.stringMatching(/--shard 2\/2 /)])
      expect(r.log('check')).toContain('taking bridge-shard-2: no answer within 1s')
      expect(checkPosts(r)).toEqual([expect.stringMatching(/state=success .*shard 2 here: cyclops did not answer/)])
    })

    it('the cap covers every wait of the shard: two waits of 60% of it are stuck, though each is under it', async () => {
      const r = setup([...others, waiting(1)], jobs)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], {
        ...env(ALL_REMOTE, '3600'),
        CI_PART_LOCK_WAIT_MAX: '10',
      })
      let over = false
      void run.done.then(() => {
        over = true
      })
      const running = `ci-part/bridge-shard-2\tpending\t${A}cyclops\trunning on cyclops`
      // A wait that reaches 6 s, "running on", a wait that reaches 5 s. The shards are polled jobs first, then statuses, so a poll that
      // began before a write may read it a moment later: each row is held for two poll starts, which is one whole poll that read it.
      // (A row replaced before any poll read it would leave the first wait at 5 s and the total at 10, which is not over the cap.)
      for (const row of [waiting(6), running, waiting(5)]) {
        const base = polls(r)
        await vi.waitUntil(() => over || polls(r) > base, { timeout: scaled(30_000), interval: 25 })
        if (over) break
        setRows(r, [...others, row])
        const written = polls(r)
        await vi.waitUntil(() => over || polls(r) > written + 1, { timeout: scaled(30_000), interval: 25 })
      }
      // the poll that reads it writes stuck; the fold loop reads that on its own beat, so answer only once it took the shard (or
      // never did: a red build ends here, with the part's pass)
      await vi
        .waitUntil(() => over || tryLog(() => r.log('check')).includes('taking bridge-shard-2'), {
          timeout: scaled(30_000),
          interval: 250,
        })
        .catch(() => {})
      if (!over) setRows(r, [...others, pass('bridge-shard-2', 'cyclops')])
      expect(await run.done, run.out()).toBe(0)
      expect(r.log('check')).toContain(
        `taking bridge-shard-2: waiting for a lock on cyclops for 11s in all, over its queue cap (10s): ${WHAT}`,
      )
      expect(rest(r)).toEqual([expect.stringMatching(/--shard 2\/2 /)])
    })

    it('a heartbeat that went stale holds nothing: taken at CI_PART_WAIT, as a part that is only working', async () => {
      const r = setup([...others, waiting(5)], jobs) // the same words at every poll: nobody beats
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...env(ALL_REMOTE, '1'), CI_PART_BEAT_STALE: '1' })
      expect(await run.done, run.out()).toBe(0)
      expect(r.log('check')).toContain('taking bridge-shard-2: no answer within 1s')
      expect(rest(r)).toEqual([expect.stringMatching(/--shard 2\/2 /)])
    })

    it('once it runs (a "running on" status above the wait), the normal wait applies from then', async () => {
      const r = setup([...others, waiting(1)], jobs)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], queued)
      await beats(r, run, 6)
      expect(r.log('check')).not.toContain('taking')
      setRows(r, [...others, `ci-part/bridge-shard-2\tpending\t${A}cyclops\trunning on cyclops`, waiting(7)])
      expect(await run.done, run.out()).toBe(0)
      expect(r.log('check')).toContain('taking bridge-shard-2: no answer within 1s')
    })
  })

  it('a part working when the quiet group ends, and green before the wait is over, is not taken', async () => {
    const r = setup(
      [pass('bridge-shard-1', 'delphi'), pass('bridge-shard-2', 'cyclops')],
      ['delphi\tin_progress', 'cyclops\tcompleted'],
    )
    // the vitest part goes green while check waits
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE, '60'))
    await vi.waitUntil(
      () => existsSync(join(r.T, 'calls')) && r.calledLines().some((l) => l.includes('test:contract')),
      {
        // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
        timeout: 30_000,
        interval: 50,
      },
    )
    writeFileSync(
      join(r.home, 'rows'),
      `${[pass('bridge-shard-1', 'delphi'), pass('bridge-shard-2', 'cyclops'), pass('vitest', 'delphi')].join('\n')}\n`,
    )
    expect(await run.done, run.out()).toBe(0)
    expect(vitest(r)).toEqual([])
  })

  it("no parts asked for (every switch off): check runs today's loud group, the whole rest and Vitest, and reads no part", async () => {
    const r = setup([], [])
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], {})
    expect(await run.done, run.out()).toBe(0)
    expect(rest(r)).toEqual([expect.not.stringContaining('--shard')])
    expect(vitest(r)).toHaveLength(1)
    expect(readFileSync(r.env.GH_LOG as string, 'utf8')).not.toContain('/jobs')
  })

  it('parts asked for but no way to read them (no CI_ATTEMPT_URL): every part runs here, as today', async () => {
    const r = setup([pass('bridge-shard-1', 'delphi')], ['delphi\tcompleted'])
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { CI_REMOTE_PARTS: ALL_REMOTE })
    expect(await run.done, run.out()).toBe(0)
    expect(rest(r)).toEqual([expect.not.stringContaining('--shard')])
    expect(vitest(r)).toHaveLength(1)
  })

  describe('check as a part on Titan (CI_STATUS_PREFIX ci-part: check-titan, docs/CI-MACHINES.md, "check on Titan")', () => {
    const PART = { ...env(ALL_REMOTE), CI_STATUS_PREFIX: 'ci-part' }
    const partPosts = (r: ReturnType<typeof repo>) =>
      readFileSync(r.env.GH_LOG as string, 'utf8')
        .split('\n')
        .filter((l) => l.includes('-X POST') && l.includes('context=ci-part/check ') && !l.includes('state=pending'))
    // the suites mutex never had: ci_mutex for `suites` gives up as on its timeout, every other lock as before
    const NO_SUITES = `eval "real_$(declare -f ci_mutex)"
ci_mutex() { [ "$2" = suites ] && { echo "ci-local: timed out waiting for suites" >&2; return 1; }; real_ci_mutex "$@"; }`

    it('has no parts of its own: the whole rest and Vitest run here, and its per-test file is gathered', async () => {
      const r = setup([pass('bridge-shard-1', 'delphi')], ['delphi\tcompleted'])
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], PART)
      expect(await run.done, run.out()).toBe(0)
      expect(run.out()).toContain(
        'check runs as a part here (ci-part/): it has no parts of its own; CI_REMOTE_PARTS ignored',
      )
      expect(rest(r)).toEqual([expect.not.stringContaining('--shard')])
      expect(vitest(r)).toEqual([
        expect.stringContaining(`--reporter=${join(r.clone, 'scripts/ci-test-results-vitest.ts')}`),
      ])
      const sha = r.git(r.clone, 'rev-parse', 'HEAD')
      expect(r.calledLines().filter((l) => l.includes('ci-test-results.ts '))).toEqual([
        expect.stringContaining(`-check-tests.tsv ${sha} `),
      ])
      expect(partPosts(r)).toEqual([expect.stringContaining('state=success')])
      expect(readFileSync(r.env.GH_LOG as string, 'utf8')).not.toContain('/jobs')
    })

    // A part queued for the suites lock says so (docs/CI-MACHINES.md, "A part queued for a lock"): a heavy run holds the lock, the
    // part's pending status turns to "waiting for lock: <n>s on ...: <what>" at each beat, and to "running on" once it has it.
    const ghLog = (r: ReturnType<typeof repo>) =>
      existsSync(r.env.GH_LOG as string) ? readFileSync(r.env.GH_LOG as string, 'utf8') : ''
    const pendings = (r: ReturnType<typeof repo>) =>
      ghLog(r)
        .split('\n')
        .filter((l) => l.includes('-X POST') && l.includes('context=ci-part/check ') && l.includes('state=pending'))
        .map((l) => l.replace(/^.*-f description=/, '').replace(/ -f target_url=.*$/, ''))
    // a beat of one second: a seam inside the copy of the script under test, not a knob (CI_PART_BEAT is at least 10 s, always)
    const FAST_BEAT = 'part_beat_secs() { echo 1; }'
    const jobLog = (r: ReturnType<typeof repo>) => {
      try {
        return r.log('check')
      } catch {
        return '' // not started yet
      }
    }
    /** A heavy run (a gate) that holds the suites lock until the file `go` is there. */
    async function holder(r: ReturnType<typeof repo>) {
      const go = join(r.T, 'gate.go')
      const ran = join(r.T, 'gate.ran')
      const gate = spawn(
        'bash',
        [join(here, 'heavy-lock.sh'), 'run', 'g1', '--', 'sh', '-c', `echo ran > "${ran}"; ${waitForFile(go)}`],
        {
          env: {
            PATH: process.env.PATH ?? '',
            HOME: r.home,
            HEAVY_LOCK_POLL: '0.1',
            TALOS_HEAVY_GUARD: join(r.T, 'none'),
            TALOS_HEAVY_SLOTS: '1', // one slot: the run waits for the lock itself, not for a turn before it starts
          },
        },
      )
      live.push(gate)
      await vi.waitUntil(() => existsSync(ran), { timeout: scaled(30_000), interval: 25 })
      return () => writeFileSync(go, '')
    }

    // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
    it('queued for the suites lock: it posts "waiting for lock" while it waits, and "running on" once it has the lock', async () => {
      const r = setup([], [])
      // the loud group's Vitest step waits for a file: the part runs on, long enough for the main shell to say so
      r.inject(`step_vitest() { ${waitForFile('$HOME/part-fin')}; }`)
      r.inject(FAST_BEAT)
      const release = await holder(r)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...PART, TALOS_HEAVY_SLOTS: '1' })
      await vi.waitUntil(() => pendings(r).some((d) => d.startsWith('waiting for lock: ')), {
        timeout: scaled(30_000),
        interval: 25,
      })
      release()
      await vi.waitUntil(() => pendings(r).at(-1)?.startsWith('running on '), { timeout: scaled(30_000), interval: 25 })
      writeFileSync(join(r.home, 'part-fin'), '')
      expect(await run.done, run.out()).toBe(0)
      const all = pendings(r)
      expect(all[0]).toMatch(/^running on /)
      expect(all.filter((d) => d.startsWith('waiting for lock: '))[0]).toMatch(
        /^waiting for lock: \d+s on .+: the heavy lock/,
      )
      expect(partPosts(r)).toEqual([expect.stringContaining('state=success')])
    })

    it('a lock wait shorter than one beat posts nothing of its own', async () => {
      const r = setup([], [])
      const release = await holder(r)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...PART, TALOS_HEAVY_SLOTS: '1' }) // a beat of 30 s
      await vi.waitUntil(() => /waiting for the heavy lock/.test(jobLog(r)), { timeout: scaled(30_000), interval: 25 })
      release()
      expect(await run.done, run.out()).toBe(0)
      expect(pendings(r)).toEqual([expect.stringMatching(/^running on /)])
    })

    // each call of ci_part_beat is written down (with the file it would write), so a test waits for the wait's own events
    const SPY = `eval "real_$(declare -f ci_part_beat)"
ci_part_beat() { echo "beat [$CI_LOCKWAIT_FILE]" >> "$HOME/beats"; real_ci_part_beat "$@"; }`
    const beats = (r: ReturnType<typeof repo>) =>
      existsSync(join(r.home, 'beats')) ? readFileSync(join(r.home, 'beats'), 'utf8').trim().split('\n') : []

    it('only a part posts its lock wait: the same wait as Lemnos’s own check (local-ci/) writes no beat file and posts nothing', async () => {
      for (const prefix of ['ci-part', 'local-ci']) {
        const r = setup([], [])
        r.inject(SPY)
        const release = await holder(r)
        r.inject(FAST_BEAT)
        const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], {
          ...(prefix === 'ci-part' ? PART : {}),
          TALOS_HEAVY_SLOTS: '1',
        })
        // the wait goes on for several looks of the lock (CI_POLL, 0.05 s each): the beat has had its chances
        await vi.waitUntil(() => beats(r).length >= 3, { timeout: scaled(30_000), interval: 25 })
        if (prefix === 'ci-part')
          await vi.waitUntil(() => pendings(r).some((d) => d.startsWith('waiting for lock: ')), {
            timeout: scaled(30_000),
            interval: 25,
          })
        release()
        expect(await run.done, run.out()).toBe(0)
        if (prefix === 'ci-part')
          expect(new Set(beats(r))).toEqual(new Set([expect.stringMatching(/\/check\.lockwait\]$/)]))
        else {
          expect(new Set(beats(r)), prefix).toEqual(new Set(['beat []'])) // no file: the job writes nothing
          expect(ghLog(r), prefix).not.toContain('waiting for lock')
        }
      }
    })

    it('a job killed while it waits: its failure is the last status posted, no waiting or running after it', async () => {
      const r = setup([], [])
      r.inject(FAST_BEAT)
      const release = await holder(r)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...PART, TALOS_HEAVY_SLOTS: '1' })
      await vi.waitUntil(() => pendings(r).some((d) => d.startsWith('waiting for lock: ')), {
        timeout: scaled(30_000),
        interval: 25,
      })
      // the job's own process group (the run's record): killed outright, so it leaves no result file
      const runs = join(r.home, '.cache/talos-ci/runs')
      const group = readdirSync(runs)
        .map((n) => join(runs, n, 'results', 'check.group'))
        .find((f) => existsSync(f))
      expect(group).toBeDefined()
      killGroup(Number(readFileSync(group as string, 'utf8').trim()), 'SIGKILL')
      expect(await run.done).toBe(1)
      release()
      const posts = ghLog(r)
        .split('\n')
        .filter((l) => l.includes('-X POST') && l.includes('context=ci-part/check '))
        .map((l) => /state=(\w+)/.exec(l)?.[1])
      expect(posts.at(-1)).toBe('failure')
    })

    it('a failed setup: "not tested" (an error Lemnos takes back), never a red, and nothing run', async () => {
      const r = setup([], [])
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...PART, FAIL_ON: 'build' })
      expect(await run.done, run.out()).toBe(0)
      expect(partPosts(r)).toEqual([expect.stringMatching(/state=error .*description=not tested: setup failed on /)])
      expect(rest(r)).toEqual([])
    })

    it('the suites lock not had in time: "not tested", and the per-test file is still written', async () => {
      const r = setup([], [])
      r.inject(NO_SUITES)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], PART)
      expect(await run.done, run.out()).toBe(0)
      expect(partPosts(r)).toEqual([
        expect.stringMatching(/state=error .*description=not tested: the suites lock was not had in time on /),
      ])
      expect(r.calledLines().filter((l) => l.includes('ci-test-results.ts '))).toHaveLength(1)
    })

    // the quiet hold had, the loud one not (a heavy run took the lock in between): ci_mutex gives up on the second `suites`
    const NO_LOUD = `eval "real_$(declare -f ci_mutex)"
ci_mutex() {
  if [ "$2" = suites ] && [ -f "$RESULTS/held-once" ]; then echo "ci-local: timed out waiting for suites" >&2; return 1; fi
  [ "$2" != suites ] || : > "$RESULTS/held-once"
  real_ci_mutex "$@"
}`

    it('the quiet group green, then the loud hold not had in time: "not tested" too, not a red', async () => {
      const r = setup([], [])
      r.inject(NO_LOUD)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], PART)
      expect(await run.done, run.out()).toBe(0)
      expect(partPosts(r)).toEqual([
        expect.stringMatching(/state=error .*description=not tested: the suites lock was not had in time on /),
      ])
      expect(vitest(r)).toEqual([])
    })

    it('a red quiet group is a red, though the loud hold was never asked for', async () => {
      const r = setup([], [])
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...PART, FAIL_ON: 'test:contract' })
      expect(await run.done, run.out()).toBe(1)
      expect(partPosts(r)).toEqual([expect.stringContaining('state=failure')])
      expect(vitest(r)).toEqual([])
    })

    it("the contract suite's tests go in the per-test file too", async () => {
      const r = setup([], [])
      expect(await r.start(['--ref', 'HEAD', '--jobs', 'check'], PART).done).toBe(0)
      expect(r.calledLines().filter((l) => l.includes('test:contract'))).toEqual([
        expect.stringContaining(`--reporter=${join(r.clone, 'scripts/ci-test-results-vitest.ts')}`),
      ])
    })

    it("with parts on other machines, Lemnos's own check names them in its per-test file's call", async () => {
      const r = setup(
        [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), pass('bridge-shard-2', 'cyclops')],
        ['delphi\tcompleted', 'cyclops\tcompleted'],
      )
      expect(await r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE)).done).toBe(0)
      expect(r.calledLines().filter((l) => l.includes('ci-test-results.ts '))).toEqual([
        expect.stringMatching(/-check-tests\.tsv \w+ \S+ bridge-shard-1:delphi vitest:delphi bridge-shard-2:cyclops /),
      ])
    })

    it('CI_CHECK_PART_REFUSE=1: the part says "not tested" at once and runs nothing; local-ci/check ignores it', async () => {
      const r = setup([], [])
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...PART, CI_CHECK_PART_REFUSE: '1' })
      expect(await run.done, run.out()).toBe(0)
      expect(partPosts(r)).toEqual([
        expect.stringMatching(
          /state=error .*description=not tested: forced \(CI_CHECK_PART_REFUSE=1, a manual dispatch\)/,
        ),
      ])
      expect(r.calledLines().filter((l) => l.includes('typecheck') || l.includes('test-parallel'))).toEqual([])
      const own = setup([], [])
      const ownRun = own.start(['--ref', 'HEAD', '--jobs', 'check'], { CI_CHECK_PART_REFUSE: '1' })
      expect(await ownRun.done, ownRun.out()).toBe(0)
      expect(checkPosts(own)).toEqual([expect.stringContaining('state=success')])
    })

    it('a red test is a red, as a part too, and the per-test file is still written', async () => {
      const r = setup([], [])
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...PART, FAIL_ON: '--maxWorkers' })
      expect(await run.done, run.out()).toBe(1)
      expect(partPosts(r)).toEqual([expect.stringContaining('state=failure')])
      expect(r.calledLines().filter((l) => l.includes('ci-test-results.ts '))).toHaveLength(1)
    })

    it("Lemnos's own check (local-ci/) without the suites lock is a red, as before: only a part says not tested", async () => {
      const r = setup([], [])
      r.inject(NO_SUITES)
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], {})
      expect(await run.done, run.out()).toBe(1)
      expect(checkPosts(r)).toEqual([expect.stringContaining('state=failure')])
    })
  })

  it('a malformed CI_REMOTE_PARTS is refused before anything is posted', async () => {
    const r = setup([], [])
    for (const bad of ['check:delphi', 'vitest', 'vitest:Delphi;x']) {
      const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { ...env(bad) })
      expect(await run.done, bad).toBe(64)
    }
  })
})
