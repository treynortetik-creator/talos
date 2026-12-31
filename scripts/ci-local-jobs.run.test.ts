import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { noStatus, repo } from './ci-local-jobs-helpers'
import { systemPathWithout } from './ci-test-env'

const withStatus = ['--ref', 'HEAD']
const runner = { CI_REPO: 'owner/repo' }
const GH = `case "$1" in repo) echo owner/repo; exit 0 ;; esac
echo "$*" >> "$GH_LOG"
case "$*" in *"-X POST"*) exit 0 ;; *"/statuses?"*) [ ! -f "$HOME/fail-reads" ] || exit 1; cat "$HOME/rows" 2>/dev/null ;; *"/jobs"*) cat "$HOME/jobs" 2>/dev/null ;; esac
exit 0`
describe.concurrent('ci-local.sh: several machines answer for one commit', () => {
  const A = 'https://example.test/runs/9/attempts/1#'
  const env = { ...runner, CI_ATTEMPT_URL: A, CI_STATUS_URL: `${A}lemnos` }
  it("a pass here does not cover another machine's red of this attempt", async () => {
    const r = repo(
      `job_x() { printf '%s\\n' 'local-ci/x\tfailure\t${A}titan\tx failed on titan; see its run' > "$HOME/rows"; }`,
      { gh: GH },
    )
    const run = r.start([...withStatus, '--jobs', 'x'], env)
    expect(await run.done).toBe(1)
    expect(r.finals('local-ci/x')).toEqual([
      expect.stringMatching(/state=failure .*description=x failed on titan; see its run/),
    ])
  })
})

describe.concurrent('ci-local.sh: secrets stay in the run', () => {
  it('install, build, a job and a job under the suites mutex never see the token or the runner settings; the run itself uses them', async () => {
    const r = repo(
      'suites_then_audit() { env | sort > "$HOME/jobenv"; ci_mutex "$LOCKS" suites sh -c \'env | sort > "$HOME/suitesenv"\'; }',
      {
        pnpm: 'echo "$1" >> "$HOME/steps"; env | sort > "$HOME/pnpmenv.$1"; exit 0',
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
    expect(readFileSync(r.at('steps'), 'utf8').match(/^(typecheck|lint)$/gm)).toEqual(['typecheck', 'lint'])
    expect(r.finals('report-ci/fast')).toEqual([expect.stringContaining('state=success ')])
    for (const f of ['pnpmenv.install', 'pnpmenv.build', 'jobenv', 'suitesenv'])
      expect(readFileSync(r.at(f), 'utf8'), f).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN)=/m)
    expect(readFileSync(r.at('jobenv'), 'utf8')).not.toMatch(
      /^(CI_REPO|CI_STATUS_WHERE|CI_STATUS_URL|CI_SHA_FILE|CI_WT_BASE|CI_SLEEP_GUARD)=/m,
    )
    expect(r.posted()).toMatch(
      /description=passed on ci-runner .*target_url=https:\/\/example.test\/runs\/9 token=a-token/,
    )
  })

  it('a remote link with a token in it is never printed', async () => {
    const r = repo('job_x() { :; }')
    r.git(r.clone, 'remote', 'set-url', 'origin', 'https://x-access-token:SECRET123@127.0.0.1:1/o/r.git')
    const run = r.start([...noStatus, '--jobs', 'x'], { CI_GIT_LIMIT: '2' })
    await run.done
    expect(run.out()).toContain('https://127.0.0.1:1/o/r.git')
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
  it('goes on when every condition holds; unsafe privileges or access stop it, before anything is posted', async () => {
    const r = repo('job_x() { :; }')
    const owner = join(r.T, 'owner-home')
    const tmux = join(r.T, 'tmux-501')
    mkdirSync(join(owner, '.config/talos'), { recursive: true })
    mkdirSync(tmux)
    // the system's own tools, minus any claude or chronos this machine has: those must not count
    const system = systemPathWithout(r.T, ['claude', 'chronos'])
    rmSync(join(r.T, 'bin/claude')) // the harness's refusing stub
    const PATH = `${join(r.T, 'bin')}:${system}`
    type Case = { admin?: number; open?: string; says?: RegExp }
    const cases: Case[] = [
      {},
      { admin: 0, says: /refusing on the owner's machine: this user is in the admin group/ },
      { admin: 64, says: /could not check admin membership \(dseditgroup exit 64\)/ },
      { open: owner, says: /the owner's home .* can be listed/ },
      { open: tmux, says: /the owner's tmux folder .* can be listed/ },
    ]
    for (const { admin = 67, open, says } of cases) {
      r.tool('dseditgroup', `exit ${admin}`) // checkmember: 0 is a member, 67 is not
      for (const d of [owner, tmux]) chmodSync(d, d === open ? 0o755 : 0o000)
      const run = r.start([...(says ? withStatus : noStatus), '--jobs', 'x'], {
        ...runner,
        CI_OWNER_MACHINE: '1',
        CI_LIVE_OWNER: userInfo().username, // must be a user of this machine: the one running the tests stands in, its folders faked
        CI_LIVE_HOME: owner,
        CI_LIVE_TMUX: tmux,
        PATH,
      })
      const code = await run.done
      for (const d of [owner, tmux]) chmodSync(d, 0o700)
      expect(code, run.out()).toBe(says ? 1 : 0)
      if (says) expect(run.out()).toMatch(says)
    }
    expect(r.posted()).toBe('')
  })
})
