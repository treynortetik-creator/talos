// Part of what was ci-local-jobs.test.ts (helpers: ci-local-jobs-helpers.ts).
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { askingGit, here, noStatus, realGit, repo } from './ci-local-jobs-helpers'

describe('ci-local.sh: git never waits for a person', () => {
  it.each(['prompt', 'stdin', 'hang'])(
    'a fetch that would %s: the run goes on, and says which remote and why',
    async (how) => {
      const r = repo('job_x() { :; }', { git: askingGit })
      const run = r.start([...noStatus, '--ref', 'HEAD', '--jobs', 'x'], { GIT_FAKE_NET: how, CI_GIT_LIMIT: '2' })
      const code = await Promise.race([run.done, new Promise<string>((res) => setTimeout(() => res('hung'), 45_000))])
      expect(code, run.out()).toBe(0)
      // the remote it could not reach, and the likely reason
      expect(run.out()).toMatch(/ci-local: git fetch of .*origin\.git (stopped after 2s|failed)/)
      expect(run.out()).toContain('no credential?')
      if (how === 'hang') expect(run.out()).toContain('stopped after 2s')
    },
  )

  it.each(['slow-term', 'no-term'])(
    'a fetch stopped at the limit (%s): its whole process group goes, TERM first; a lock it left is named, not removed',
    async (how) => {
      const r = repo('job_x() { :; }', { git: askingGit })
      const pids = join(r.T, 'git.pids')
      const lock = join(r.clone, '.git', 'FETCH_HEAD.lock')
      const run = r.start([...noStatus, '--ref', 'HEAD', '--jobs', 'x'], {
        GIT_FAKE_NET: how,
        GIT_FAKE_PIDS: pids,
        GIT_FAKE_LOCK: lock,
        CI_GIT_LIMIT: '2',
      })
      const code = await Promise.race([run.done, new Promise<string>((res) => setTimeout(() => res('hung'), 45_000))])
      expect(code, run.out()).toBe(0)
      // nothing of that git survives the call: not the git, not its child
      const [gitPid, childPid] = readFileSync(pids, 'utf8').trim().split(' ').map(Number) as [number, number]
      const alive = (p: number) => {
        try {
          process.kill(p, 0)
          return true
        } catch {
          return false
        }
      }
      expect(alive(gitPid), 'git').toBe(false)
      expect(alive(childPid), 'its child').toBe(false)
      expect(run.out()).toContain('stopped after 2s')
      // TERM came first: the one that stops on TERM saw it
      if (how === 'slow-term') expect(existsSync(`${pids}.term`)).toBe(true)
      // the lock it left: named, still there (it may not be ours to remove)
      expect(run.out()).toMatch(/it left .*\.git\/FETCH_HEAD\.lock \(not removed/)
      expect(existsSync(lock)).toBe(true)
    },
  )

  it('a remote link with a token in it is never printed', async () => {
    const r = repo('job_x() { :; }', { git: askingGit })
    execFileSync(realGit, [
      '-C',
      r.clone,
      'remote',
      'set-url',
      'origin',
      'https://x-access-token:SECRET123@example.com/o/r.git',
    ])
    const run = r.start([...noStatus, '--ref', 'HEAD', '--jobs', 'x'], { GIT_FAKE_NET: 'prompt', CI_GIT_LIMIT: '2' })
    await run.done
    expect(run.out()).toContain('https://example.com/o/r.git')
    expect(run.out()).not.toContain('SECRET123')
  })
})

describe('ci-local.sh and the parts it sources (scripts/ci-local/)', () => {
  it('a copy without its scripts/ci-local/ folder stops at once with exit 64 and says why: nothing run, posted or recorded', async () => {
    const r = repo('job_x() { touch "$HOME/ran"; }')
    rmSync(join(r.clone, 'scripts', 'ci-local'), { recursive: true, force: true })
    const run = r.start(['--ref', 'HEAD', '--jobs', 'x'])
    expect(await run.done).toBe(64)
    expect(run.out()).toContain('ci-local.sh needs the scripts/ci-local/ folder beside it')
    expect(existsSync(join(r.home, 'ran'))).toBe(false)
    expect(existsSync(r.env.GH_LOG)).toBe(false)
    expect(existsSync(join(r.home, '.cache/talos-ci/runs'))).toBe(false)
  })

  // A run can wait an hour for a slot or for its commit. A checkout pulled meanwhile (a hand run from a builder's own tree) must
  // not hand it newer job code: every part is read before any wait.
  // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
  it('a part changed while the run waits for its slot is not used: the run keeps the version it started with', async () => {
    // at most 60 s, so a failed test cannot leave the loop running for ever
    const r = repo(
      'job_hold() { touch "$HOME/holding"; for _ in $(seq 600); do [ -f "$HOME/go" ] && break; sleep 0.1; done; }',
    )
    const part = join(r.clone, 'scripts/ci-local/jobs-image.sh')
    writeFileSync(part, `${readFileSync(part, 'utf8')}job_probe() { echo original > "$HOME/probe"; }\n`)
    const a = r.start([...noStatus, '--jobs', 'hold'], { CI_SLOTS: '1' })
    // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => existsSync(join(r.home, 'holding')), { timeout: 30_000, interval: 50 })
    const b = r.start([...noStatus, '--jobs', 'probe'], { CI_SLOTS: '1' })
    // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
    await vi.waitUntil(() => b.out().includes('waiting for a free slot'), { timeout: 30_000, interval: 50 })
    writeFileSync(part, readFileSync(part, 'utf8').replace('echo original', 'echo swapped'))
    writeFileSync(join(r.home, 'go'), '')
    expect(await a.done).toBe(0)
    expect(await b.done, b.out()).toBe(0)
    expect(readFileSync(join(r.home, 'probe'), 'utf8').trim()).toBe('original')
  })

  it('a part that does not parse stops it at once too (exit 64), not half-way through a run', async () => {
    const r = repo('job_x() { touch "$HOME/ran"; }')
    writeFileSync(join(r.clone, 'scripts/ci-local/jobs-image.sh'), 'job_image() {\n  if then\n')
    const run = r.start(['--ref', 'HEAD', '--jobs', 'x'])
    expect(await run.done).toBe(64)
    expect(run.out()).toContain('jobs-image.sh does not parse')
    expect(existsSync(join(r.home, 'ran'))).toBe(false)
    expect(existsSync(r.env.GH_LOG)).toBe(false)
  })
})

describe('ci-local.sh jobs in a run', () => {
  it('runs jobs at the same time: each of these two only finishes if the other has started', async () => {
    const r = repo(`
job_one() { touch "$HOME/one"; for i in $(seq 1 400); do [ -f "$HOME/two" ] && return 0; sleep 0.05; done; return 1; }
job_two() { touch "$HOME/two"; for i in $(seq 1 400); do [ -f "$HOME/one" ] && return 0; sleep 0.05; done; return 1; }`)
    const run = r.start([...noStatus, '--jobs', 'one,two'])
    expect(await run.done).toBe(0)
    expect(run.out()).toContain('✓ one')
    expect(run.out()).toContain('✓ two')
    expect(run.out()).toContain('ci-local: all green')
    expect(run.out()).toMatch(/ci-local: timing: waited \d+s, setup \d+s, jobs \d+s/)
    expect(readFileSync(join(r.home, '.cache/talos-ci/logs/timings.tsv'), 'utf8')).toContain('one,two')
  })

  it("a job's time waiting for another job is told apart from its own steps, in the result line and in timings.tsv", async () => {
    // two waits for one: its wall time is mostly the wait
    const r = repo(`
job_one() { sleep 3; }
job_two() { wait_for_job one; sleep 1; }
job_three() { sleep 1; }`)
    const run = r.start([...noStatus, '--jobs', 'one,two,three'])
    expect(await run.done).toBe(0)
    const line = /✓ two \((\d+)s: (\d+)s of its own steps, (\d+)s waiting for another job\)/.exec(run.out())
    expect(line, run.out()).not.toBeNull()
    const [wall, steps, waited] = (line as RegExpExecArray).slice(1).map(Number) as [number, number, number]
    expect(wall).toBe(steps + waited)
    expect(waited).toBeGreaterThanOrEqual(2)
    expect(steps).toBeLessThanOrEqual(3) // a 1 s sleep, plus whole-second rounding of the wall time and of the wait
    // a job that waited for nothing keeps its plain line
    expect(run.out()).toMatch(/✓ three \(\d+s\)\n/)
    // timings.tsv: a ninth column, each job's wall/steps seconds; the first eight are as before. A tenth, appended: the desktop
    // job's pty peak and limit, "-" for a run without it (older rows keep nine and read the same). An eleventh: the run's bun. A twelfth:
    // the seconds of Chronos's suite inside check, "chronos=-" for a run that did not have it. A thirteenth: the steps taken from the
    // gate's result (reuse_gate_step), "reused=-" for a run that took none.
    const row = readFileSync(join(r.home, '.cache/talos-ci/logs/timings.tsv'), 'utf8')
      .trim()
      .split('\n')
      .pop() as string
    const cols = row.split('\t')
    expect(cols).toHaveLength(13)
    expect(cols[9]).toBe('-')
    expect(cols[10]).toBe('bun=1.4.4')
    expect(cols[11]).toBe('chronos=-')
    expect(cols[12]).toBe('reused=-')
    // and each job's log says first which bun it runs, and from where
    expect(r.log('two').split('\n')[0]).toBe(`bun: 1.4.4 (${join(r.T, 'bin')}/bun)`)
    expect(cols[3]).toBe('one,two,three')
    const per = Object.fromEntries((cols[8] as string).split(',').map((p) => p.split('=')))
    expect(Object.keys(per).sort()).toEqual(['one', 'three', 'two'])
    expect(per.two).toBe(`${wall}/${steps}`)
    const [oneWall, oneSteps] = (per.one as string).split('/').map(Number)
    expect(oneWall).toBe(oneSteps)
  })

  // Phase B: with CI_TITAN_IMAGE=on Titan posts local-ci/image, so Lemnos leaves image out: not run, nothing posted for it. The
  // rest is a default run (no --jobs), so its skips are planned as before.
  it("CI_REMOTE_JOBS=image: image is another machine's; it is neither run nor posted here, everything else is", async () => {
    const stubs = ['check', 'mod', 'image', 'desktop', 'mobile']
      // a child process, as a job's tests are: it sees only what is exported
      .map((j) => `job_${j}() { echo "${j} [$(bash -c 'echo "\${CI_REMOTE_JOBS:-}"')]" >> "$HOME/ran"; }`)
      .join('\n')
    const r = repo(stubs)
    const run = r.start(['--ref', 'HEAD'], { CI_REMOTE_JOBS: 'image' })
    expect(await run.done, run.out()).toBe(0)
    const ran = readFileSync(join(r.home, 'ran'), 'utf8').trim().split('\n').sort()
    // and the jobs that do run never see it (it is this script's, not theirs)
    expect(ran).toEqual(['check []', 'desktop []', 'mobile []', 'mod []'])
    const posted = readFileSync(r.env.GH_LOG, 'utf8')
    expect(posted).not.toContain('context=local-ci/image')
    for (const j of ['check', 'mod', 'desktop', 'mobile']) expect(posted, j).toContain(`context=local-ci/${j} `)
    expect(run.out()).toContain('image runs on another machine')
    // a job that is not one of the five is refused, not ignored
    const bad = repo(stubs).start(['--ref', 'HEAD', '--no-status'], { CI_REMOTE_JOBS: 'imag' })
    expect(await bad.done).toBe(64)
  })

  // The release needs exactly these five (browser is cut, 2026-12-11: ad-hoc live runs). This fails if browser returns to the default
  // run, or the default drops below five.
  it('the default run is exactly check, mod, image, desktop and mobile; browser is no job and is refused by name', async () => {
    const local = readFileSync(join(here, 'ci-local.sh'), 'utf8')
    expect(/^PR="" REF="" JOBS="([a-z,]+)"/m.exec(local)?.[1]).toBe('check,mod,image,desktop,mobile')
    const stubs = ['check', 'mod', 'image', 'desktop', 'mobile', 'browser']
      .map((j) => `job_${j}() { echo "${j}" >> "$HOME/ran"; }`)
      .join('\n')
    const r = repo(stubs, { docker: 'exit 0' })
    const run = r.start(['--ref', 'HEAD', '--no-status'])
    expect(await run.done, run.out()).toBe(0)
    expect(readFileSync(join(r.home, 'ran'), 'utf8').trim().split('\n').sort()).toEqual([
      'check',
      'desktop',
      'image',
      'mobile',
      'mod',
    ])
    const bad = repo(stubs).start(['--ref', 'HEAD', '--no-status', '--jobs', 'browser'])
    expect(await bad.done).not.toBe(0)
  })

  describe('the nyx job (apps/nyx)', () => {
    const URL = { NYX_TEST_ADMIN_URL: 'postgres://u:p@h:1' }
    const sudo = (code: number) => `echo "sudo $*" >> "$CALLS"; exit ${code}`
    const fakeNpm = 'echo "npm $* DB=${NYX_TEST_ADMIN_URL:+set}" >> "$CALLS"; exit 0'
    const nyxLog = (r: ReturnType<typeof repo>) => r.log('nyx')
    const linux = '[ "$1" = -s ] && { echo Linux; exit 0; }\nexec /usr/bin/uname "$@"'
    const mac = linux.replace('Linux', 'Darwin')
    // a colima VM that is down until `colima start`; docker answers once it is up
    const vm = {
      uname: mac,
      colima: 'echo "colima $*" >> "$CALLS"; [ "$1" = start ] && touch "$HOME/vm-up"; [ "$1" = start ]',
      docker: '[ "$1" = context ] && { echo colima-talos-ci; exit 0; }; [ -f "$HOME/vm-up" ]',
      sleep: 'exit 0',
    }
    // a node new enough for Nyx's version check (jobs-nyx.sh), unless a test brings its own
    const go = async (tools: Record<string, string>, extra: Record<string, string>, tree = true) => {
      // not a Mac with colima, and a Postgres that answers at once, unless a test says otherwise (the colima tests below)
      const r = repo('', { node: 'exit 0', uname: linux, pg_isready: 'exit 0', ...tools })
      if (tree) {
        mkdirSync(join(r.clone, 'apps/nyx'), { recursive: true })
        writeFileSync(join(r.clone, 'apps/nyx/package.json'), '{}\n')
        r.git(r.clone, 'add', 'apps/nyx')
        r.git(r.clone, 'commit', '-qm', 'nyx')
      }
      // NYX_CI_NO_DOCKER cleared: a runner that sets it for its own nyx job must not skip the Docker check under test
      const run = r.start(['--ref', 'HEAD', '--jobs', 'nyx', '--no-status'], {
        NYX_CI_NO_DOCKER: '',
        NYX_PG_WAIT: '0',
        ...extra,
      })
      return { r, run, code: await run.done }
    }
    it('on a tree without apps/nyx it says not run, plainly, and installs nothing', async () => {
      const { r, run, code } = await go({ npm: fakeNpm, sudo: sudo(0) }, URL, false)
      expect(code, run.out()).toBe(1)
      expect(nyxLog(r)).toContain('NOT RUN: install-core (no apps/nyx in this tree)')
      expect(existsSync(join(r.T, 'calls'))).toBe(false)
    })
    it('without NYX_TEST_ADMIN_URL it fails loudly, before any install', async () => {
      const { r, run, code } = await go({ npm: fakeNpm, sudo: sudo(0) }, { NYX_TEST_ADMIN_URL: '' })
      expect(code, run.out()).toBe(1)
      expect(nyxLog(r)).toContain('NYX_TEST_ADMIN_URL is not set')
      expect(existsSync(join(r.T, 'calls'))).toBe(false) // no npm, no pnpm
    })
    it('with it: Docker check, frozen installs of both roots, typecheck and tests of both, no pnpm install', async () => {
      const { r, run, code } = await go({ npm: fakeNpm, sudo: sudo(0) }, URL)
      expect(code, run.out()).toBe(0)
      expect(r.calledLines().map((c) => c.replace(/ --maxWorkers=\d+/, ''))).toEqual([
        'sudo -n docker info',
        'npm ci --prefix apps/nyx DB=set',
        'npm ci --prefix apps/nyx/web DB=set',
        'npm run typecheck --prefix apps/nyx DB=set',
        'npm run typecheck --prefix apps/nyx/web DB=set',
        'npm test --prefix apps/nyx -- DB=set',
        'npm test --prefix apps/nyx/web DB=set',
      ])
      expect(nyxLog(r)).not.toContain('postgres://')
    })
    it('VM down at the start: colima starts through docker_up, Postgres is polled until it answers, then the tests run', async () => {
      // the third look answers; the URL is fake and the stub never prints it
      const pg =
        'echo "pg_isready $*" >> "$CALLS"; n=$(cat "$HOME/pg-n" 2>/dev/null || echo 0); echo $((n + 1)) > "$HOME/pg-n"; [ "$n" -ge 2 ]'
      const { r, run, code } = await go(
        { npm: fakeNpm, sudo: sudo(0), ...vm, pg_isready: pg },
        { ...URL, NYX_PG_WAIT: '20', NYX_PG_POLL: '0.05' },
      )
      expect(code, run.out()).toBe(0)
      const calls = r.calledLines()
      expect(calls).toContain('colima start --profile talos-ci')
      expect(calls.filter((c) => c.startsWith('pg_isready')).length).toBe(3)
      expect(calls.indexOf('colima start --profile talos-ci')).toBeLessThan(calls.indexOf('pg_isready -q -h h -p 1'))
      expect(calls.some((c) => c.startsWith('npm test --prefix apps/nyx'))).toBe(true)
      expect(nyxLog(r)).toMatch(/Postgres reachable after \d+s/)
    })
    it('Postgres never answers: NOT RUN, posted as a failure (never success), no install, no test; the URL is not in the log', async () => {
      const secret = 'postgres://u:hunter2secret@example.com:5999'
      const r = repo('', { node: 'exit 0', uname: linux, npm: fakeNpm, sudo: sudo(0), pg_isready: 'exit 2' })
      mkdirSync(join(r.clone, 'apps/nyx'), { recursive: true })
      writeFileSync(join(r.clone, 'apps/nyx/package.json'), '{}\n')
      r.git(r.clone, 'add', 'apps/nyx')
      r.git(r.clone, 'commit', '-qm', 'nyx')
      const run = r.start(['--ref', 'HEAD', '--jobs', 'nyx'], {
        NYX_CI_NO_DOCKER: '',
        NYX_TEST_ADMIN_URL: secret,
        NYX_PG_WAIT: '0',
      })
      expect(await run.done, run.out()).toBe(1)
      expect(nyxLog(r)).toContain('NOT RUN: Postgres not reachable after 0 s')
      expect(existsSync(join(r.T, 'calls'))).toBe(false)
      const posted = readFileSync(r.env.GH_LOG, 'utf8')
      expect(posted).toMatch(/state=failure .*context=local-ci\/nyx/)
      expect(posted).not.toMatch(/state=success .*context=local-ci\/nyx/)
      for (const text of [nyxLog(r), run.out(), posted]) {
        expect(text).not.toContain('hunter2secret')
        expect(text).not.toContain('postgres://')
      }
    })
    it('with a Node older than Nyx needs it fails before any install, naming the version', async () => {
      const { r, run, code } = await go({ npm: fakeNpm, sudo: sudo(0), node: 'exit 1' }, URL)
      expect(code, run.out()).toBe(1)
      expect(nyxLog(r)).toContain('Nyx needs Node >= 26.13.0')
      expect(r.calledLines().some((c) => c.startsWith('npm'))).toBe(false)
    })
    it('a failing web typecheck stops it before any test; a failing typecheck of the core does too', async () => {
      for (const prefix of ['apps/nyx', 'apps/nyx/web']) {
        const npm = `echo "npm $*" >> "$CALLS"; [[ "$*" == "run typecheck --prefix ${prefix}" ]] && exit 1; exit 0`
        const { r, run, code } = await go({ npm, sudo: sudo(0) }, URL)
        expect(code, run.out()).toBe(1)
        expect(r.calledLines().some((c) => c.startsWith('npm test'))).toBe(false)
      }
    })
    it('without a working Docker it fails loudly before any install; NYX_CI_NO_DOCKER=1 says the coverage is skipped and runs on', async () => {
      const bad = await go({ npm: fakeNpm, sudo: sudo(1) }, URL)
      expect(bad.code, bad.run.out()).toBe(1)
      expect(nyxLog(bad.r)).toContain('sudo -n docker info failed')
      expect(bad.r.calledLines()).toEqual(['sudo -n docker info'])
      const off = await go({ npm: fakeNpm, sudo: sudo(1) }, { ...URL, NYX_CI_NO_DOCKER: '1' })
      expect(off.code, off.run.out()).toBe(0)
      expect(nyxLog(off.r)).toContain('Docker coverage skipped')
      expect(off.r.calledLines().some((c) => c.startsWith('sudo'))).toBe(false)
    })
  })

  it('a failing job fails the run, the others still finish, and each result is posted on its own', async () => {
    const r = repo(`
job_bad() { echo "the reason" >> "$1"; return 1; }
job_slow() { sleep 1; touch "$HOME/slow-finished"; }`)
    const run = r.start(['--ref', 'HEAD', '--jobs', 'bad,slow'])
    expect(await run.done).toBe(1)
    expect(existsSync(join(r.home, 'slow-finished'))).toBe(true)
    expect(run.out()).toContain('✗ bad')
    expect(run.out()).toContain('the reason')
    expect(run.out()).toContain('ci-local: FAILED: bad')
    const posted = readFileSync(r.env.GH_LOG, 'utf8')
    expect(posted).toMatch(/state=failure .*context=local-ci\/bad/)
    expect(posted).toMatch(/state=success .*context=local-ci\/slow/)
  })

  // ci-runner.sh fallback runs a job another machine did not answer, and says why in the job's status (docs/CI-MACHINES.md,
  // "Status names and texts"): an owner reading it sees why Lemnos answered
  it('a job taken over for another machine (CI_FALLBACK_NOTES) ends its status with why, passed or failed', async () => {
    const r = repo(`
job_bad() { echo "the reason" >> "$1"; return 1; }
job_slow() { :; }
job_plain() { :; }`)
    const run = r.start(['--ref', 'HEAD', '--jobs', 'bad,slow,plain'], {
      CI_FALLBACK_NOTES: 'bad=titan errored;slow=titan did not answer',
    })
    expect(await run.done).toBe(1)
    const posts = readFileSync(r.env.GH_LOG, 'utf8')
      .split('\n')
      .filter((l) => l.includes('-X POST') && !l.includes('state=pending'))
    const of = (j: string) => posts.find((l) => l.includes(`context=local-ci/${j} `)) ?? ''
    expect(of('slow')).toMatch(/state=success .*description=passed on \S+ in \d+s \(fallback: titan did not answer\)$/)
    expect(of('bad')).toMatch(/state=failure .*description=failed on \S+; see .*\(fallback: titan errored\)$/)
    expect(of('plain')).toMatch(/state=success /)
    expect(of('plain')).not.toContain('fallback')
    // a malformed note is refused before anything runs
    for (const bad of ['image=Titan!', 'image', '=titan errored', 'image=titan errored;'])
      expect(await repo('').start([...noStatus, '--jobs', 'plain'], { CI_FALLBACK_NOTES: bad }).done, bad).toBe(64)
  })

  // A Titan part that fails is Linux's red (owner, 11-25: Mac first): Titan says "not tested" and reports the red to report-ci/, and
  // the Mac, which takes the job over, is the one that decides. Shown with the image job (a stub: no Docker here).
  describe("a Titan image that fails: the Mac's own run decides", () => {
    const A = 'https://example.test/runs/9/attempts/1#'
    const titan = {
      CI_STATUS_PREFIX: 'local-ci',
      CI_TITAN_PART: '1',
      CI_ATTEMPT_URL: A,
      CI_STATUS_URL: `${A}titan`,
      CI_RUN_ID: '9',
    }
    const TLOG = '~/.cache/talos-ci/logs/2026-11-25/abc1234-image.log'
    const posts = (r: ReturnType<typeof repo>, ctx: string) =>
      readFileSync(r.env.GH_LOG, 'utf8')
        .split('\n')
        .filter((l) => l.includes('-X POST') && l.includes(`context=${ctx} `) && !l.includes('state=pending'))
    const rows = (...lines: string[]) => ({
      docker: 'exit 0', // the cleanup after any image run
      gh: `case "$1" in repo) echo owner/repo ;; api) echo "$*" >> "$GH_LOG"
  case "$*" in *"/statuses?"*) printf '%s\\n' ${lines.map((l) => `'${l}'`).join(' ')} ;; esac ;; esac`,
    })

    it('on Titan: a red image is "not tested" under local-ci/ and a failure under report-ci/, so the Mac takes it over', async () => {
      const r = repo('job_image() { echo "docker build failed" >> "$1"; return 1; }', { docker: 'exit 0' })
      const run = r.start(['--ref', 'HEAD', '--jobs', 'image'], titan)
      expect(await run.done, run.out()).toBe(0)
      expect(posts(r, 'local-ci/image')).toEqual([
        expect.stringMatching(
          /state=error .*description=not tested: Titan failed image, log ~\/\.cache\/talos-ci\/logs\/.*-image\.log;/,
        ),
      ])
      expect(posts(r, 'report-ci/image')).toEqual([
        expect.stringMatching(
          /state=failure .*description=Titan failed image, log ~\/\.cache\/talos-ci\/logs\/.*-image\.log/,
        ),
      ])
    })

    it('on Titan: a green image also says so under report-ci/; without CI_TITAN_PART a red stays a red', async () => {
      const r = repo('job_image() { :; }', { docker: 'exit 0' })
      expect(await r.start(['--ref', 'HEAD', '--jobs', 'image'], titan).done).toBe(0)
      expect(posts(r, 'local-ci/image')).toEqual([expect.stringMatching(/state=success /)])
      expect(posts(r, 'report-ci/image')).toEqual([expect.stringMatching(/state=success .*description=passed on /)])
      const plain = repo('job_image() { return 1; }', { docker: 'exit 0' })
      expect(await plain.start(['--ref', 'HEAD', '--jobs', 'image'], { ...titan, CI_TITAN_PART: '' }).done).toBe(1)
      expect(posts(plain, 'local-ci/image')).toEqual([expect.stringMatching(/state=failure /)])
      expect(posts(plain, 'report-ci/image')).toEqual([])
    })

    const taken = {
      CI_ATTEMPT_URL: A,
      CI_STATUS_URL: `${A}lemnos`,
      CI_RUN_ID: '9',
      CI_FALLBACK_NOTES: 'image=titan errored',
    }
    const titanRed = `local-ci/image\terror\t${A}titan\tnot tested: Titan failed image, log ${TLOG}; the Mac re-runs it`

    it('on the Mac: the take-over passes, and the status, output and log say "Titan-only failure, not counted" with the log', async () => {
      const r = repo('job_image() { :; }', rows(titanRed))
      const run = r.start(['--ref', 'HEAD', '--jobs', 'image'], taken)
      expect(await run.done, run.out()).toBe(0)
      const text = `Titan-only failure, not counted: image, log ${TLOG}`
      expect(posts(r, 'local-ci/image')).toEqual([
        expect.stringContaining(`state=success -f context=local-ci/image -f description=${text}`),
      ])
      expect(r.log('image')).toContain(text)
      expect(run.out()).toContain(text)
    })

    it('on the Mac: red here too is red, with no "not counted"; a take-over of a job Titan never failed says nothing of Titan', async () => {
      const bad = repo('job_image() { return 1; }', rows(titanRed))
      expect(await bad.start(['--ref', 'HEAD', '--jobs', 'image'], taken).done).toBe(1)
      expect(posts(bad, 'local-ci/image')).toEqual([expect.stringMatching(/state=failure /)])
      expect(posts(bad, 'local-ci/image').join('\n')).not.toContain('not counted')
      const quiet = repo(
        'job_image() { :; }',
        rows(`local-ci/image\terror\t${A}titan\trun on titan ended before this job reported`),
      )
      expect(await quiet.start(['--ref', 'HEAD', '--jobs', 'image'], taken).done).toBe(0)
      expect(posts(quiet, 'local-ci/image').join('\n')).not.toContain('Titan')
    })
  })

  it('a job killed from outside is a failure, never a pass', async () => {
    const r = repo("\njob_killed() { sh -c 'kill -KILL $PPID'; }\n")
    const run = r.start([...noStatus, '--jobs', 'killed'])
    expect(await run.done).toBe(1)
    expect(run.out()).toContain('✗ killed')
    expect(r.log('killed')).toContain('died without a result')
  })

  it('a job that does not exist is a failure, and asking twice runs a job once', async () => {
    const r = repo('\njob_once() { echo ran >> "$HOME/once"; }\n')
    const run = r.start([...noStatus, '--jobs', 'once,nope,once'])
    expect(await run.done).toBe(1)
    expect(run.out()).toContain('✗ nope')
    expect(readFileSync(join(r.home, 'once'), 'utf8').trim()).toBe('ran')
  })

  it('the two Swift jobs never overlap, whatever order they are asked for', async () => {
    const swift = (me: string) =>
      `job_${me}() { echo "start ${me}" >> "$HOME/swift"; sleep 0.5; echo "end ${me}" >> "$HOME/swift"; }`
    const r = repo(`\n${swift('desktop')}\n${swift('mobile')}\njob_other() { sleep 0.1; }\n`)
    expect(await r.start([...noStatus, '--jobs', 'mobile,other,desktop']).done).toBe(0)
    expect(readFileSync(join(r.home, 'swift'), 'utf8').trim().split('\n')).toEqual([
      'start mobile',
      'end mobile',
      'start desktop',
      'end desktop',
    ])
  })

  it('a cancelled run stops its jobs and what they started, and lets go of the slot', async () => {
    const r = repo(`
job_long() { sleep 120 & echo "$!" > "$HOME/grandchild"; wait; }`)
    const run = r.start([...noStatus, '--jobs', 'long'])
    const pidFile = join(r.home, 'grandchild')
    await vi.waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', {
      // timing-ok: moved unchanged from ci-local-jobs.test.ts, whose waits the lint had accepted
      timeout: 30_000,
      interval: 25,
    })
    const pid = Number(readFileSync(pidFile, 'utf8'))
    run.child.kill('SIGTERM')
    expect(await run.done).toBe(130)
    expect(spawnSync('kill', ['-0', String(pid)]).status).not.toBe(0)
    expect(existsSync(join(r.home, '.cache/talos-ci/locks/slot-1'))).toBe(false)
  })
})
