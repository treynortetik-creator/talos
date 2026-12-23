// gate-reads: .github/workflows/ci.yml
// scripts/ci-runner.sh for the split over machines (docs/CI-MACHINES.md, phase A step 3): `plan` (which machine runs what, from
// the repository's switches), `run` for a part machine and `preflight` (the owner's Mac). Run for real, with a fake ci-local.sh that writes down how it was called and a
// fake `gh` that serves the commit's statuses and the run's jobs from files.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { copyCiLocalParts, copyRunnerMainQueue } from './ci-test-env'
import { fakeTool } from './fake-tool'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) {
    spawnSync('chmod', ['-R', 'u+rwx', d])
    rmSync(d, { recursive: true, force: true })
  }
}, 60_000) // many temp trees: the default 10 s ran out under a busy gate
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'cirm-'))
  dirs.push(d)
  return d
}

/** A clone with origin, the script copied in, a fake ci-local.sh and fake tools. */
function setup(tools: Record<string, string> = {}) {
  const T = scratch()
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim()
  const origin = join(T, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', origin])
  const clone = join(T, 'clone')
  mkdirSync(join(clone, 'scripts'), { recursive: true })
  git(clone, 'init', '-q', '-b', 'main')
  git(clone, 'remote', 'add', 'origin', origin)
  writeFileSync(join(clone, 'a'), 'a')
  git(clone, 'add', '-A')
  git(clone, 'commit', '-qm', 'a')
  git(clone, 'push', '-q', 'origin', 'main')
  const real = git(clone, 'rev-parse', 'HEAD')
  for (const f of ['ci-runner.sh', 'ci-local.sh'])
    if (existsSync(join(here, f))) writeFileSync(join(clone, 'scripts', f), readFileSync(join(here, f), 'utf8'))
  copyCiLocalParts(join(clone, 'scripts')) // the parts ci-local.sh sources in place
  copyRunnerMainQueue(join(clone, 'scripts')) // the part ci-runner.sh sources for run
  mkdirSync(join(clone, '.github/workflows'), { recursive: true }) // the bun pin is read from ci.yml
  const ciYml = readFileSync(join(here, '../.github/workflows/ci.yml'), 'utf8')
  writeFileSync(join(clone, '.github/workflows/ci.yml'), ciYml)
  const calls = join(T, 'calls')
  const fakeLocal = join(T, 'fake-ci-local.sh')
  writeFileSync(
    fakeLocal,
    `#!/bin/bash
{ echo "args: $*"; for v in CI_STATUS_PREFIX CI_REMOTE_PARTS CI_ATTEMPT_URL CI_RUN_ID CI_STATUS_URL TALOS_FUZZ_MS CI_PUSH_BEFORE CI_WORKERS TALOS_RELEASE_DRYRUN; do echo "$v=\${!v}"; done; } > "${calls}"\n`,
  )
  const bin = join(T, 'bin')
  mkdirSync(bin)
  const tool = (name: string, body: string) => fakeTool(bin, name, `#!/bin/bash\n${body}\n`)
  tool('caffeinate', 'exit 0')
  tool('bun', `echo ${/bun-version: ([\d.]+)/.exec(ciYml)?.[1]}`) // the pinned bun, as the tools step leaves it
  tool(
    'gh',
    `case "$*" in
  *"workflow run"*) echo "$*" >> "${T}/gh-workflow-calls"; [ ! -f "${T}/workflow-fail" ] || exit 1 ;;
  *"-X POST"*) echo "$*" >> "${T}/gh-posts" ;;
  *"/statuses?"*) cat "${T}/rows" 2>/dev/null ;;
  *"/jobs"*) [ ! -f "${T}/jobs-fail" ] || exit 1; [ ! -f "${T}/jobs-fail-once" ] || { rm -f "${T}/jobs-fail-once"; exit 1; }; cat "${T}/jobs" 2>/dev/null ;;
  *"/pulls/"*) echo "\${GH_PR_STATE:-open}" ;;
  *"auth token"*) echo "$*" >> "${T}/gh-auth-calls"; echo "\${GH_FAKE_LOGIN_TOKEN:-}" ;;
  *"/actions/runners"*)
    echo "gh-runners: GH_TOKEN=$GH_TOKEN" >> "${T}/gh-runners-calls"
    if [ -f "${T}/runners-slow" ]; then sleep 30; fi
    if [ -f "${T}/runners-fail" ]; then echo "gh: Resource not accessible by integration (HTTP 403)" >&2; exit 1; fi
    if [ -f "${T}/runners" ]; then cat "${T}/runners"; else
      for l in talos-ci talos-ci-delphi talos-ci-cyclops; do printf 'online\tself-hosted,%s\n' "$l"; done
    fi ;;
esac
exit 0`,
  )
  for (const [n, b] of Object.entries(tools)) tool(n, b)
  const run = (sub: string, env: Record<string, string>) => {
    const r = spawnSync('bash', [join(clone, 'scripts/ci-runner.sh'), sub], {
      cwd: clone,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: join(T, 'home'),
        TMPDIR: T,
        CI_LOCAL_SCRIPT: fakeLocal,
        GH_TOKEN: 't',
        GITHUB_REPOSITORY: 'owner/talos-app',
        ...env,
      },
    })
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '')
  const rows = (lines: string[]) => writeFileSync(join(T, 'rows'), `${lines.join('\n')}\n`)
  // the repository's runners as `gh api ... --jq` prints them: status, TAB, labels; every machine online unless a test says otherwise
  const runners = (lines: string[]) => writeFileSync(join(T, 'runners'), `${lines.join('\n')}\n`)
  const runnersFail = () => writeFileSync(join(T, 'runners-fail'), '')
  const runnersSlow = () => writeFileSync(join(T, 'runners-slow'), '')
  const authCalls = () => (existsSync(join(T, 'gh-auth-calls')) ? readFileSync(join(T, 'gh-auth-calls'), 'utf8') : '')
  const runnerCalls = () =>
    existsSync(join(T, 'gh-runners-calls')) ? readFileSync(join(T, 'gh-runners-calls'), 'utf8') : ''
  const jobs = (lines: string[]) => writeFileSync(join(T, 'jobs'), `${lines.join('\n')}\n`)
  const jobsFail = () => writeFileSync(join(T, 'jobs-fail'), '')
  const jobsFailOnce = () => writeFileSync(join(T, 'jobs-fail-once'), '') // the next read of the job list fails, the ones after it do not
  const workflowCalls = () =>
    existsSync(join(T, 'gh-workflow-calls')) ? readFileSync(join(T, 'gh-workflow-calls'), 'utf8') : ''
  const workflowFails = () => writeFileSync(join(T, 'workflow-fail'), '')
  const ghPosts = () => (existsSync(join(T, 'gh-posts')) ? readFileSync(join(T, 'gh-posts'), 'utf8') : '')
  mkdirSync(join(T, 'home'))
  return {
    T,
    clone,
    real,
    run,
    called,
    rows,
    runners,
    runnersFail,
    runnersSlow,
    authCalls,
    runnerCalls,
    jobs,
    jobsFail,
    jobsFailOnce,
    workflowCalls,
    workflowFails,
    ghPosts,
    local: join(clone, 'scripts/ci-local.sh'),
  }
}
const push = (sha: string) => ({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha })
const outputsAll = (out: string) =>
  Object.fromEntries(
    out
      .trim()
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  )
// The plan's outputs, as printed. A plan names no browser output at all (browser is cut: ad-hoc live runs), which the first
// describe of the plan pins by exact equality.
const outputs = (out: string) => outputsAll(out)

describe('ci-runner.sh plan: one commit, and which machine runs what', () => {
  it('Delphi and Cyclops on: their parts go to them, and Lemnos is told to fold them in', () => {
    const s = setup()
    const o = outputs(s.run('plan', { ...push(s.real), CI_DELPHI: 'on', CI_CYCLOPS: 'on' }).out)
    expect(o.delphi).toBe('bridge-shard-1,vitest')
    expect(o.cyclops).toBe('bridge-shard-2')
    expect(o.remote_parts).toBe('bridge-shard-1:delphi vitest:delphi bridge-shard-2:cyclops')
  })
})

// Titan's runner hung 4 h 23 m in a fetch that waited on a credential prompt. A fake git that, for a fetch or ls-remote, asks
// (a terminal prompt or stdin) or never answers; everything else is the real git.
const realGit = spawnSync('bash', ['-c', 'unset -f git; command -v git'], { encoding: 'utf8' }).stdout.trim()

describe('ci-runner.sh run: the planned commit is the one tested, and nothing is guessed', () => {
  it('a dispatch tests the planned commit, not the branch name, which may have moved since plan', () => {
    const s = setup()
    s.run('run', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main', CI_PLAN_SHA: s.real })
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real}\n`)
    expect(s.called()).not.toContain('--full')
  })
})

// Quick checks per push and the nightly's lanes (docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)"): both are armed only by the
// repository variables CI_PUSH_MODE=quick and CI_NIGHTLY_LANES=on. Unset, the plan and the run are the ones every describe above pins.
describe('quick pushes and the nightly lanes (CI_PUSH_MODE, CI_NIGHTLY_LANES)', () => {
  describe('nightly-verdict: a night with a lane that was not tested (or red) must not read as green (issue 437)', () => {
    const RUN = 'https://example.test/r/actions/runs/9'
    const LANES = ['check', 'mobile', 'desktop'] // the three Mac lanes
    const ok = (c: string) => `nightly-ci/${c}\tsuccess\t${RUN}/attempts/1#lemnos\tpassed on x in 30s`
    const allOk = () => LANES.map(ok)
    const env = (s: { real: string }, extra: Record<string, string> = {}) => ({
      ...push(s.real),
      GITHUB_EVENT_NAME: 'schedule',
      CI_PLAN_SHA: s.real,
      GITHUB_RUN_ID: '9',
      TALOS_CI_SCHEDULE_QUIET_HOURS: 'off',
      ...extra,
    })
    it.each([
      [
        'an error "not tested" (mobile did not get its slot)',
        'mobile',
        'error',
        'not tested: RUNNER: no slot within 45 min',
        'not tested',
      ],
      ['a red lane', 'check', 'failure', 'failed on ci-runner', 'red'],
      ['a lane still pending after every job ended', 'desktop', 'pending', 'running on ci-runner', 'still pending'],
    ])('%s: exit 1, naming the lane and why', (_n, lane, state, desc, word) => {
      const s = setup()
      s.rows([`nightly-ci/${lane}\t${state}\t${RUN}/attempts/1#lemnos\t${desc}`, ...allOk()])
      const r = s.run('nightly-verdict', env(s))
      expect(r.code).toBe(1)
      expect(r.out).toContain(`nightly-ci/${lane}`)
      expect(r.out).toContain(word)
      expect(r.out).toContain(desc)
      expect(r.err + r.out).toContain('::error::')
      expect(r.out).not.toContain('every lane passed')
    })
  })
})
