// scripts/ci-local.sh, one run: each job's result is posted on its own and nothing else ever reads as a pass (a job killed, skipped, cancelled,
// red on another machine, or tested by a run that left tests out); the token and the owner's own Mac stay out of reach of code under test.
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dirs, noStatus, repo, script, until } from './ci-local-jobs-helpers'
import { cleanEnv, systemPathWithout } from './ci-test-env'
import { ROOT } from './size-report.ts'

const withStatus = ['--ref', 'HEAD']
const runner = { CI_REPO: 'owner/repo' }
type Repo = ReturnType<typeof repo>
/** A fake GitHub: the commit's statuses from ~/rows and the run's jobs from ~/jobs ("a, b, link, words" lines); ~/fail-reads makes a read fail. */
const GH = `case "$1" in repo) echo owner/repo; exit 0 ;; esac
echo "$*" >> "$GH_LOG"
case "$*" in *"-X POST"*) exit 0 ;; *"/statuses?"*) [ ! -f "$HOME/fail-reads" ] || exit 1; cat "$HOME/rows" 2>/dev/null ;; *"/jobs"*) cat "$HOME/jobs" 2>/dev/null ;; esac
exit 0`
const waitfor = 'waitfor() { local i; for i in $(seq 1 1200); do [ -f "$1" ] && return 0; sleep 0.05; done; return 1; }'

describe.concurrent('ci-local.sh: what a run posts', () => {
  it('a failing job fails the run, the others still finish, a killed job is a failure, and each result is posted on its own', async () => {
    const r = repo(`
job_bad() { echo "the reason" >> "$1"; return 1; }
job_killed() { sh -c 'kill -KILL $PPID'; }
job_slow() { sleep 1; touch "$HOME/slow-finished"; }`)
    const run = r.start([...withStatus, '--jobs', 'bad,killed,slow'])
    expect(await run.done).toBe(1)
    expect(existsSync(r.at('slow-finished'))).toBe(true)
    for (const s of ['✗ bad', 'the reason', '✗ killed', 'ci-local: FAILED: bad killed']) expect(run.out()).toContain(s)
    expect(r.log('killed')).toContain('died without a result')
    for (const [job, state] of Object.entries({ bad: 'failure', killed: 'failure', slow: 'success' }))
      expect(r.finals(`local-ci/${job}`)).toEqual([expect.stringContaining(`state=${state} `)])
    expect(r.locks()).toEqual([])
  })

  it('a cancelled run closes what it never finished as not tested, never as a pass', async () => {
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
      const r = repo('job_long() { sleep 120 & touch "$HOME/in"; wait; }')
      const run = r.start([...withStatus, '--jobs', 'long'], {
        ...runner,
        CI_STATUS_URL: 'https://example.test/runs/9',
      })
      await until(() => existsSync(r.at('in')))
      run.child.kill(sig)
      expect(await run.done, sig).toBe(130)
      expect(r.finals('local-ci/long')).toEqual([
        expect.stringMatching(
          /state=error .*description=not tested: run cancelled before this job reported .*target_url=https:\/\/example\.test\/runs\/9/,
        ),
      ])
      expect(r.locks()).toEqual([])
    }
  })

  // A passed job of a run without --full is not an answer to --full: it left tests out (scripts/test-groups.txt).
  it.each([
    ['--full', 2],
    ['', 1],
  ])(
    'a run with %j that waited behind a plain run of the same commit runs the job %i time(s) in all',
    async (flag, all) => {
      const r = repo(`${waitfor}\njob_x() { echo ran >> "$HOME/runs"; waitfor "$HOME/go"; }`)
      const count = () => (existsSync(r.at('runs')) ? readFileSync(r.at('runs'), 'utf8').trim().split('\n').length : 0)
      const a = r.start([...noStatus, '--jobs', 'x'], { CI_SLOTS: '2' })
      await until(() => count() === 1)
      const b = r.start([...noStatus, ...(flag ? [flag] : []), '--jobs', 'x'], { CI_SLOTS: '2' })
      await until(() => b.out().includes('already being tested') || count() > 1)
      r.touch('go')
      await a.done
      expect(await b.done).toBe(0)
      expect(count()).toBe(all)
    },
  )

  it("a second run of the commit takes the first one's failure over: it never covers it with a pass", async () => {
    const r = repo(`${waitfor}
job_flaky() { echo ran >> "$HOME/flaky-runs"; waitfor "$HOME/b-waiting"; return 1; }
job_other() { :; }`)
    const a = r.start([...withStatus, '--jobs', 'flaky'], { CI_SLOTS: '2' })
    await until(() => existsSync(r.at('flaky-runs')))
    const b = r.start([...withStatus, '--jobs', 'flaky,other'], { CI_SLOTS: '2' })
    await until(() => b.out().includes('already being tested'))
    r.touch('b-waiting')
    expect(await a.done).toBe(1)
    await b.done
    expect(r.finals('local-ci/flaky').at(-1)).toContain('state=failure')
    expect(readFileSync(r.at('flaky-runs'), 'utf8')).toBe('ran\n')
  })

  it('a run that waited for its slot tests and posts for the commit the PR has by then', async () => {
    const r = repo(
      '',
      {},
      'touch "$HOME/before-slot"; for i in $(seq 1 1200); do [ -f "$HOME/go" ] && break; sleep 0.05; done',
    )
    const src = join(r.T, 'other')
    r.git(r.T, 'clone', '-q', join(r.T, 'origin.git'), src)
    const push = (msg: string) => {
      r.git(src, 'commit', '-q', '--allow-empty', '-m', msg)
      r.git(src, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head')
      return r.git(src, 'rev-parse', 'HEAD')
    }
    const A = push('a')
    const run = r.start(['--pr', '7', '--jobs', 'nope'])
    await until(() => existsSync(r.at('before-slot')))
    const B = push('b')
    r.touch('go')
    expect(await run.done).toBe(1) // there is no job "nope"
    expect(run.out()).toContain(`(${A.slice(0, 7)} -> ${B.slice(0, 7)}); testing ${B.slice(0, 7)}`)
    expect(r.finals('local-ci/nope')).toEqual([expect.stringContaining(`repos/owner/repo/statuses/${B} `)])
    expect(r.posted()).not.toContain(A)
    expect(r.locks()).toEqual([])
    expect(r.git(r.clone, 'worktree', 'list').split('\n')).toHaveLength(1) // its scratch worktree is gone
  })
})

describe.concurrent('ci-local.sh: several machines answer for one commit', () => {
  const A = 'https://example.test/runs/9/attempts/1#'
  const env = { ...runner, CI_ATTEMPT_URL: A, CI_STATUS_URL: `${A}lemnos` }
  const rows = (r: Repo, lines: string[]) => writeFileSync(r.at('rows'), `${lines.join('\n')}\n`)

  it("a pass here does not cover another machine's red of this attempt", async () => {
    const r = repo(`${waitfor}\njob_x() { touch "$HOME/in"; waitfor "$HOME/go"; }`, { gh: GH })
    const run = r.start([...withStatus, '--jobs', 'x'], env)
    await until(() => existsSync(r.at('in')))
    rows(r, [`local-ci/x\tfailure\t${A}titan\tx failed on titan; see its run`])
    r.touch('go')
    expect(await run.done).toBe(1)
    expect(r.finals('local-ci/x')).toEqual([
      expect.stringMatching(/state=failure .*description=x failed on titan; see its run/),
    ])
  })

  it('statuses that cannot be read at the end are never a green, and the context says why', async () => {
    const r = repo('job_x() { touch "$HOME/fail-reads"; }', { gh: GH })
    expect(await r.start([...withStatus, '--jobs', 'x'], env).done).toBe(1)
    expect(r.finals('local-ci/x')).toEqual([
      expect.stringMatching(/state=failure .*could not read this attempt's statuses; re-run/),
    ])
  })

  it('a part of check that failed on its machine fails check, with the part and the machine in the text', async () => {
    const r = repo('', { gh: GH })
    writeFileSync(join(r.clone, 'apps/bridge/scripts/test-parallel.ts'), '// knows --shard K/N\n')
    r.git(r.clone, 'commit', '-qam', 'runner with --shard')
    const pass = (part: string, m: string) => `ci-part/${part}\tsuccess\t${A}${m}\tpassed on ${m} in 60s`
    rows(r, [
      pass('bridge-shard-1', 'delphi'),
      pass('vitest', 'delphi'),
      `ci-part/bridge-shard-2\tfailure\t${A}cyclops\tfailed on cyclops`,
    ])
    writeFileSync(r.at('jobs'), 'delphi\tcompleted\ncyclops\tcompleted\n')
    const run = r.start([...withStatus, '--jobs', 'check'], {
      ...env,
      CI_RUN_ID: '9',
      CI_REMOTE_PARTS: 'bridge-shard-1:delphi vitest:delphi bridge-shard-2:cyclops',
      CI_PART_POLL: '0.2',
      CI_PART_WAIT: '30',
    })
    expect(await run.done).toBe(1)
    expect(r.finals('local-ci/check')).toEqual([
      expect.stringMatching(/state=failure .*description=bridge shard 2 failed on cyclops; see its run/),
    ])
  })

  it('a part or report-only job is refused under local-ci/, so it can never post into a gating context', async () => {
    const r = repo('job_vitest() { :; }')
    for (const job of ['bridge-shard-1', 'bridge-shard-2', 'vitest', 'stock-mac']) {
      const run = r.start([...withStatus, '--jobs', job], runner)
      expect(await run.done, job).toBe(64)
      expect(run.out(), job).toContain(`${job} cannot post under local-ci/`)
    }
    expect(r.posted()).toBe('')
  })

  it('a Mac without Xcode fails the mobile job; elsewhere it is a recorded skip; never "passed on"', async () => {
    for (const [os, code, text] of [
      ['Darwin', 1, 'state=failure'],
      ['Linux', 0, 'skipped (xcodegen or xcodebuild is not installed'],
    ] as const) {
      const r = repo('', { swift: 'exit 0', uname: `[ "$1" = -s ] && echo ${os} || /usr/bin/uname "$@"` })
      for (const d of [
        'App',
        'BridgeGuard',
        'TalosAudioCore',
        'TalosCrashCore',
        'TalosPushCore',
        'TalosRelayCore',
        'TalosShareCore',
      ]) {
        mkdirSync(join(r.clone, 'apps/mobile/ios', d), { recursive: true })
        writeFileSync(join(r.clone, 'apps/mobile/ios', d, 'test.sh'), 'exit 0\n')
      }
      r.git(r.clone, 'add', 'apps/mobile')
      r.git(r.clone, 'commit', '-qm', 'an iPhone shell')
      const run = r.start([...withStatus, '--jobs', 'mobile'], { ...runner, CI_XCODE_TOOLS: 'no-such-xcode-tool' })
      expect(await run.done, run.out()).toBe(code)
      expect(r.finals('local-ci/mobile').join(), os).toContain(text)
      expect(r.posted(), os).not.toContain('passed on')
    }
  })
})

// The run's own shell holds the token (statuses): the commit's install and build scripts and its tests never do.
describe.concurrent('ci-local.sh: secrets stay in the run', () => {
  it('install, build, a job and a job under the suites mutex never see the token or the runner settings; the run itself uses them', async () => {
    const r = repo(
      'job_check() { env | sort > "$HOME/jobenv"; ci_mutex "$LOCKS" suites sh -c \'env | sort > "$HOME/suitesenv"\'; }',
      {
        pnpm: 'env | sort > "$HOME/pnpmenv.$1"; exit 0',
        gh: 't=none; [ -n "$GH_TOKEN" ] && t=$GH_TOKEN; case "$1" in repo) exit 1 ;; api) echo "$* token=$t" >> "$GH_LOG" ;; esac',
      },
    )
    mkdirSync(join(r.T, 'wt-base'))
    const run = r.start([...withStatus, '--jobs', 'check'], {
      ...runner,
      CI_STATUS_WHERE: 'ci-runner',
      CI_STATUS_URL: 'https://example.test/runs/9',
      CI_SHA_FILE: join(r.T, 'sha'),
      CI_WT_BASE: join(r.T, 'wt-base'),
      CI_SLEEP_GUARD: '0',
      GH_TOKEN: 'a-token',
      GITHUB_TOKEN: 'a-token',
    })
    expect(await run.done, run.out()).toBe(0)
    for (const f of ['pnpmenv.install', 'pnpmenv.build', 'jobenv', 'suitesenv'])
      expect(readFileSync(r.at(f), 'utf8'), f).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN)=/m)
    // a test that starts its own ci-local.sh would otherwise post to this commit or write this run's sha file
    expect(readFileSync(r.at('jobenv'), 'utf8')).not.toMatch(
      /^(CI_REPO|CI_STATUS_WHERE|CI_STATUS_URL|CI_SHA_FILE|CI_WT_BASE|CI_SLEEP_GUARD)=/m,
    )
    expect(r.posted()).toMatch(
      /description=passed on ci-runner .*target_url=https:\/\/example.test\/runs\/9 token=a-token/,
    )
  })

  it('a remote link with a token in it is never printed', async () => {
    const r = repo('job_x() { :; }')
    r.git(r.clone, 'remote', 'set-url', 'origin', 'https://x-access-token:SECRET123@example.com/o/r.git')
    const run = r.start([...noStatus, '--jobs', 'x'], { CI_GIT_LIMIT: '2' })
    await run.done
    expect(run.out()).toContain('https://example.com/o/r.git')
    expect(run.out()).not.toContain('SECRET123')
  })

  it('the nyx job without its Postgres is NOT RUN, posted as a failure, and the database link is in no log or status', async () => {
    const r = repo('', { node: 'exit 0', uname: 'echo Linux', npm: 'exit 0', sudo: 'exit 0', pg_isready: 'exit 2' })
    mkdirSync(join(r.clone, 'apps/nyx'), { recursive: true })
    writeFileSync(join(r.clone, 'apps/nyx/package.json'), '{}\n')
    r.git(r.clone, 'add', 'apps/nyx')
    r.git(r.clone, 'commit', '-qm', 'nyx')
    const run = r.start([...withStatus, '--jobs', 'nyx'], {
      NYX_CI_NO_DOCKER: '',
      NYX_TEST_ADMIN_URL: 'postgres://u:hunter2secret@example.com:5999',
      NYX_PG_WAIT: '0',
    })
    expect(await run.done, run.out()).toBe(1)
    expect(r.log('nyx')).toContain('NOT RUN: Postgres not reachable after 0 s')
    expect(r.finals('local-ci/nyx')).toEqual([expect.stringContaining('state=failure ')])
    for (const text of [r.log('nyx'), run.out(), r.posted()]) expect(text).not.toMatch(/hunter2secret|postgres:\/\//)
  })
})

describe("CI_OWNER_MACHINE=1: on the owner's own Mac the run refuses unless the wall around the live Talos is there", () => {
  it('goes on when every condition holds; each broken one is a refusal that names it, before anything is posted', async () => {
    const r = repo('job_x() { :; }')
    const owner = join(r.T, 'owner-home')
    const tmux = join(r.T, 'tmux-501')
    mkdirSync(join(owner, '.config/talos'), { recursive: true })
    mkdirSync(tmux)
    // the system's own tools, minus any claude or chronos this machine has: those must not count
    const system = systemPathWithout(r.T, ['claude', 'chronos'])
    rmSync(join(r.T, 'bin/claude')) // the harness's refusing stub
    const planted = (name: string) => {
      const d = join(r.T, `has-${name}`)
      mkdirSync(d)
      writeFileSync(join(d, name), '#!/bin/sh\n', { mode: 0o755 })
      return d
    }
    const PATH = `${join(r.T, 'bin')}:${system}`
    type Case = { env?: Record<string, string>; admin?: number; open?: string; says?: RegExp }
    const cases: Case[] = [
      {},
      { admin: 0, says: /refusing on the owner's machine: this user is in the admin group/ },
      { admin: 64, says: /could not check admin membership \(dseditgroup exit 64\)/ },
      { open: owner, says: /the owner's home .* can be listed/ },
      { open: tmux, says: /the owner's tmux folder .* can be listed/ },
      { env: { PATH: `${PATH}:${planted('claude')}` }, says: /claude is on PATH/ },
      { env: { PATH: `${PATH}:${planted('chronos')}` }, says: /chronos is on PATH/ },
      { env: { CI_LIVE_OWNER: 'nobody-here-xyz' }, says: /there is no user nobody-here-xyz/ },
      { env: { CI_LIVE_OWNER: '' }, says: /CI_LIVE_OWNER is not set/ },
      { env: { TMUX: '/tmp/tmux-501/default,1,0' }, says: /TMUX is set/ },
    ]
    for (const { env, admin = 67, open, says } of cases) {
      r.tool('dseditgroup', `exit ${admin}`) // checkmember: 0 is a member, 67 is not
      for (const d of [owner, tmux]) chmodSync(d, d === open ? 0o755 : 0o000)
      const run = r.start([...(says ? withStatus : noStatus), '--jobs', 'x'], {
        ...runner,
        CI_OWNER_MACHINE: '1',
        CI_LIVE_OWNER: userInfo().username, // must be a user of this machine: the one running the tests stands in, its folders faked
        CI_LIVE_HOME: owner,
        CI_LIVE_TMUX: tmux,
        PATH,
        ...env,
      })
      const code = await run.done
      for (const d of [owner, tmux]) chmodSync(d, 0o700)
      expect(code, run.out()).toBe(says ? 1 : 0)
      if (says) expect(run.out()).toMatch(says)
    }
    expect(r.posted()).toBe('')
  })
})

describe('ci_kill_inside', () => {
  // The function with `lsof` and `kill` replaced: lsof lists a process whose folder is wherever the test says, kill writes down who.
  const kills = (target: string, procCwd: string, cwd = '/tmp') =>
    spawnSync(
      'bash',
      ['-c', `. "${script}"\nlsof() { printf 'p4242\\nn%s\\n' "$P"; }\nkill() { echo "$@"; }\nci_kill_inside "$T"`],
      { cwd, env: { ...cleanEnv(), P: procCwd, T: target }, encoding: 'utf8' },
    ).stdout.trim()

  it('kills what runs inside a run worktree and nothing else: never for an empty path, the root or a path that is not there', () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'cilk-')))
    dirs.push(d)
    expect(kills(d, `${d}/apps/web`)).toBe('-KILL 4242')
    expect(kills(d, '/elsewhere')).toBe('')
    expect(kills('', d, d)).toBe('')
    expect(kills('/', '/')).toBe('')
    expect(kills('/no/such/worktree', '/no/such/worktree')).toBe('')
  })
})

// scripts/release-cut.sh reads the statuses a release needs from this list: a job left out of it is a job nobody waits for.
it('--print-jobs --full <sha> lists the jobs of a full run; a sha that is not a commit here is an error, not an empty list', () => {
  const list = (sha: string, extra: Record<string, string> = {}) => {
    const env = { PATH: process.env.PATH ?? '', HOME: '/nonexistent', ...extra }
    const r = spawnSync('bash', [script, '--print-jobs', '--full', sha], { cwd: ROOT, encoding: 'utf8', env })
    return `${r.status} ${r.stdout.trim().split('\n').join(' ')}`
  }
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  expect(list(head)).toBe('0 check mod image desktop mobile')
  expect(list(head, { NYX_TEST_ADMIN_URL: 'postgres://db.invalid' })).toBe('0 check mod image desktop mobile nyx')
  expect(list('f'.repeat(40))).toBe('1 ')
})

// The hostile nightly (docs/CI-MACHINES.md): main's tests under conditions the other runs never see.
it('CI_HOSTILE=1: the job sees another time zone, a temp folder with a space and a clock 30 days on; it posts only hostile-ci/*', async () => {
  const r = repo(
    `job_long() { { echo "TZ=$TZ"; echo "TMPDIR=$TMPDIR"; node -e 'console.log("days=" + Math.round((Date.now() - performance.timeOrigin - performance.now()) / 864e5))'; } > "$HOME/seen"; }`,
  )
  r.tool('node', `exec "${process.execPath}" "$@"`)
  const run = r.start([...withStatus, '--jobs', 'long'], {
    ...runner,
    CI_HOSTILE: '1',
    CPU_BURN_IDLE: '1',
    TALOS_HEAVY_GUARD: '/nonexistent',
  })
  expect(await run.done, run.out()).toBe(0)
  const seen = readFileSync(r.at('seen'), 'utf8')
  expect(seen).toMatch(/^TZ=Pacific\/(Kiritimati|Pago_Pago)$/m)
  expect(seen).toContain(`TMPDIR=${r.cache}/hostile tmp/`)
  expect(seen).toContain('days=30\n')
  expect(r.finals('hostile-ci/long')).toEqual([expect.stringContaining('state=success ')])
  expect(r.posted()).not.toMatch(/context=(local-ci|report-ci|ci-part|nightly-ci)\//)
})
