// gate-reads: .github/workflows/ci.yml
// scripts/ci-runner.sh for the split over machines (docs/CI-MACHINES.md, phase A step 3): `plan` (which machine runs what, from
// the repository's switches), `run` for a part machine and `preflight` (the owner's Mac). Run for real, with a fake ci-local.sh that writes down how it was called and a
// fake `gh` that serves the commit's statuses and the run's jobs from files.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { copyCiLocalParts, copyRunnerMainQueue, systemPathWithout } from './ci-test-env'
import { fakeTool } from './fake-tool'
import { waitForFile } from './wait-loop.ts'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'ci-runner.sh')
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
const SHA = 'a'.repeat(40)
const ATTEMPT = 'https://example.test/r/runs/9/attempts/1#'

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

describe('ci-runner.sh guard: drafts and the jobs a machine is handed', () => {
  const pr = {
    GITHUB_EVENT_NAME: 'pull_request',
    PR_NUMBER: '12',
    PR_HEAD_SHA: SHA,
    PR_HEAD_REPO: 'owner/talos-app',
  }
  it('a PR is refused, draft or not (it runs on the hosted job only); a push passes', () => {
    const s = setup()
    for (const draft of ['true', 'false', '']) {
      const r = s.run('guard', { ...pr, PR_DRAFT: draft })
      expect(r.code, draft).toBe(1)
      expect(r.err).toContain('refusing: a pull request runs on the hosted pr-hosted job')
    }
    expect(s.run('guard', push(SHA)).code).toBe(0)
  })

  it("CI_RUN_JOBS holds only check's parts", () => {
    const s = setup()
    for (const ok of ['bridge-shard-1,vitest', 'bridge-shard-2'])
      expect(s.run('guard', { ...push(SHA), CI_RUN_JOBS: ok }).code, ok).toBe(0)
    for (const bad of [
      'check,vitest',
      'check,image',
      'vitest,linux',
      'linux', // the Linux job is gone with the Linux lanes
      'image', // image runs on Lemnos only
      'check',
      'x',
      'vitest,',
      'vitest;rm',
      'image,linux',
      'image,vitest',
      'browser', // browser is cut (ad-hoc live runs): no machine is ever handed it
      'browser-e2e',
      'browser-mac',
      'mod',
    ])
      expect(s.run('guard', { ...push(SHA), CI_RUN_JOBS: bad }).code, bad).toBe(1)
  })
})

describe('ci-runner.sh plan: one commit, and which machine runs what', () => {
  it('every switch off: nothing goes anywhere else; the commit is fixed', () => {
    const s = setup()
    const r = s.run('plan', push(s.real))
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toEqual({
      sha: s.real,
      remote_parts: '',
      delphi: '',
      cyclops: '',
      shard_tools: '',
      lanes: '',
    })
  })

  it('a scheduled run on a day a dispatched nightly of its kind started plans nothing for other machines; another kind still plans', () => {
    const s = setup()
    const on = { CI_DELPHI: 'on', CI_CYCLOPS: 'on' }
    const sched = { ...push(s.real), GITHUB_EVENT_NAME: 'schedule', ...on }
    const day = new Date()
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    const marker = (kind: string) => {
      mkdirSync(join(s.T, 'home/.cache/talos-ci/nightly-dispatch'), { recursive: true })
      writeFileSync(join(s.T, `home/.cache/talos-ci/nightly-dispatch/${kind}-${date}`), '')
    }
    expect(outputs(s.run('plan', sched).out)).toMatchObject({
      delphi: 'bridge-shard-1,vitest',
      cyclops: 'bridge-shard-2',
    })
    marker('nightly')
    const r = s.run('plan', sched)
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({
      sha: s.real,
      remote_parts: '',
      delphi: '',
      cyclops: '',
    })
    // the hostile schedule has no marker of its own kind: unaffected (and it plans nothing anyway); the dispatched one plans as before
    expect(
      outputs(s.run('plan', { ...sched, GITHUB_EVENT_NAME: 'workflow_dispatch', CI_DISPATCH_NIGHTLY: 'nightly' }).out),
    ).toMatchObject({
      delphi: 'bridge-shard-1,vitest',
      cyclops: 'bridge-shard-2',
    })
  })

  it('Delphi and Cyclops on: their parts go to them, and Lemnos is told to fold them in', () => {
    const s = setup()
    const o = outputs(s.run('plan', { ...push(s.real), CI_DELPHI: 'on', CI_CYCLOPS: 'on' }).out)
    expect(o.delphi).toBe('bridge-shard-1,vitest')
    expect(o.cyclops).toBe('bridge-shard-2')
    expect(o.remote_parts).toBe('bridge-shard-1:delphi vitest:delphi bridge-shard-2:cyclops')
  })

  it('shadow: the parts run there too, but Lemnos does not wait for them or read them', () => {
    const s = setup()
    const o = outputs(s.run('plan', { ...push(s.real), CI_DELPHI: 'shadow', CI_CYCLOPS: 'on' }).out)
    expect(o.delphi).toBe('bridge-shard-1,vitest')
    expect(o.remote_parts).toBe('bridge-shard-2:cyclops')
  })

  it('a dispatch of nyx alone reaches ci-local.sh as --jobs nyx and plans no parts; bogus is refused', () => {
    const s = setup()
    const d = { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: s.real, GITHUB_REPOSITORY: 'owner/talos-app' }
    const r = s.run('plan', { ...d, INPUT_JOBS: 'nyx', CI_DELPHI: 'on', CI_CYCLOPS: 'on' })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ delphi: '', cyclops: '', remote_parts: '' })
    const run = s.run('run', { ...d, INPUT_JOBS: 'nyx', GH_TOKEN: 'x' })
    expect(run.code, run.err).toBe(0)
    expect(s.called()).toContain(`args: --ref ${s.real} --jobs nyx\n`)
    const bad = s.run('run', { ...d, INPUT_JOBS: 'bogus', GH_TOKEN: 'x' })
    expect(bad.code).toBe(1)
    expect(bad.err).toContain("'bogus' is not a job")
  })

  it('a dispatch without check sends no parts anywhere', () => {
    const s = setup()
    const o = outputs(
      s.run('plan', {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_REF: s.real,
        INPUT_JOBS: 'mod',
        CI_DELPHI: 'on',
        CI_CYCLOPS: 'on',
      }).out,
    )
    expect(o).toMatchObject({ delphi: '', cyclops: '', remote_parts: '' })
  })

  it('the commit: a push its sha, a dispatch its ref resolved once; a PR is refused', () => {
    const s = setup()
    const pr = {
      GITHUB_EVENT_NAME: 'pull_request',
      PR_NUMBER: '12',
      PR_HEAD_SHA: 'b'.repeat(40),
      PR_HEAD_REPO: 'owner/talos-app',
    }
    expect(s.run('plan', pr).code).toBe(1)
    expect(outputs(s.run('plan', push('c'.repeat(40))).out).sha).toBe('c'.repeat(40))
    expect(outputs(s.run('plan', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main' }).out).sha).toBe(s.real)
    expect(s.run('plan', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'no-such-branch' }).code).toBe(1)
  })
})

// Titan's runner hung 4 h 23 m in a fetch that waited on a credential prompt. A fake git that, for a fetch or ls-remote, asks
// (a terminal prompt or stdin) or never answers; everything else is the real git.
const realGit = spawnSync('bash', ['-c', 'unset -f git; command -v git'], { encoding: 'utf8' }).stdout.trim()
const askingGit = `real=${realGit}
sub="" i=1
while [ $i -le $# ]; do a="\${!i}"; case "$a" in -C | -c) i=$((i + 2)) ;; -*) i=$((i + 1)) ;; *) sub="$a"; break ;; esac; done
case "$sub:\${GIT_FAKE_NET:-}" in
  fetch:prompt | ls-remote:prompt)
    [ "\${GIT_TERMINAL_PROMPT:-}" != 0 ] || { echo "fatal: could not read Username: terminal prompts disabled" >&2; exit 128; }
    read -r _ ; exit 128 ;;
  fetch:stdin | ls-remote:stdin) read -r _ ; exit 128 ;;
  fetch:hang | ls-remote:hang) exec sleep 300 ;;
  # stops on TERM only after a while (slow cleanup), or never; has a child; leaves a lock file of the call behind
  fetch:slow-term | ls-remote:slow-term | fetch:no-term | ls-remote:no-term)
    : > "$GIT_FAKE_LOCK"
    # the trap first: the child then ignores TERM too, so only a KILL of the whole group stops it
    if [ "\${GIT_FAKE_NET}" = slow-term ]; then trap 'echo term > "$GIT_FAKE_PIDS.term"; sleep 2; exit 143' TERM; else trap '' TERM; fi
    sleep 300 &
    echo "$$ $!" > "$GIT_FAKE_PIDS"
    ${waitForFile('$GIT_FAKE_LOCK.never', { step: 1 })} ;;
esac
exec "$real" "$@"`

describe('ci-runner.sh: git never waits for a person', () => {
  const runAsync = (s: ReturnType<typeof setup>, sub: string, env: Record<string, string>) =>
    new Promise<{ code: number | string; out: string; err: string }>((res) => {
      const c = spawn('bash', [join(s.clone, 'scripts/ci-runner.sh'), sub], {
        cwd: s.clone,
        env: {
          PATH: `${join(s.T, 'bin')}:${process.env.PATH}`,
          HOME: join(s.T, 'home'),
          TMPDIR: s.T,
          CI_LOCAL_SCRIPT: join(s.T, 'fake-ci-local.sh'),
          GH_TOKEN: 't',
          GITHUB_REPOSITORY: 'owner/talos-app',
          CI_GIT_LIMIT: '2',
          ...env,
        },
      })
      let out = ''
      let err = ''
      c.stdout.on('data', (d) => (out += d))
      c.stderr.on('data', (d) => (err += d))
      const t = setTimeout(() => {
        c.kill('SIGKILL')
        res({ code: 'hung', out, err })
      }, 30_000)
      c.on('exit', (code) => {
        clearTimeout(t)
        res({ code: code ?? -1, out, err })
      })
    })

  it.each(['prompt', 'stdin', 'hang'])(
    'plan of a dispatch whose fetch would %s: plans from what it has, and says why',
    async (how) => {
      const s = setup({ git: askingGit })
      const r = await runAsync(s, 'plan', {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_REF: 'main',
        GIT_FAKE_NET: how,
      })
      expect(r.code, r.err).toBe(0)
      expect(outputs(r.out).sha).toBe(s.real)
      expect(r.err).toMatch(/ci-runner: git fetch of .*origin\.git (stopped after 2s|failed)/)
      expect(r.err).toContain('no credential?')
    },
  )

  const dead = (pids: string) =>
    readFileSync(pids, 'utf8')
      .trim()
      .split(' ')
      .map(Number)
      .every((p) => {
        try {
          process.kill(p, 0)
          return false
        } catch {
          return true
        }
      })

  // Five runs, each a fetch that would hang 300 s, stopped at 1 s. Each takes about 1.4 s alone, and up to 6 s on a machine
  // under heavy load (a --full gate beside CI), so the five get 120 s together. A stop that missed still fails: runAsync ends
  // a run at 30 s as 'hung', not 0.
  it('a limit of 1 s still stops a fetch that never answers (no window before the group exists)', {
    timeout: 120_000,
  }, async () => {
    const s = setup({ git: askingGit })
    for (let i = 0; i < 5; i++) {
      const r = await runAsync(s, 'plan', {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_REF: 'main',
        GIT_FAKE_NET: 'hang',
        CI_GIT_LIMIT: '1',
      })
      expect(r.code, `${i}: ${r.err}`).toBe(0)
    }
  })

  it('ci-runner.sh killed while git waits: the git group is still stopped at the limit', async () => {
    const s = setup({ git: askingGit })
    const pids = join(s.T, 'git.pids')
    const c = spawn('bash', [join(s.clone, 'scripts/ci-runner.sh'), 'plan'], {
      cwd: s.clone,
      env: {
        PATH: `${join(s.T, 'bin')}:${process.env.PATH}`,
        HOME: join(s.T, 'home'),
        TMPDIR: s.T,
        GH_TOKEN: 't',
        GITHUB_REPOSITORY: 'owner/talos-app',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        INPUT_REF: 'main',
        GIT_FAKE_NET: 'no-term',
        GIT_FAKE_PIDS: pids,
        GIT_FAKE_LOCK: join(s.T, 'x.lock'),
        CI_GIT_LIMIT: '2',
      },
    })
    await vi.waitUntil(() => existsSync(pids), { timeout: 10_000, interval: 50 })
    c.kill('SIGKILL') // the shell only: its git is in a group of its own
    await new Promise((res) => c.on('exit', res))
    // limit 2 s, then TERM ignored for 5 s, then KILL
    await vi.waitUntil(() => dead(pids), { timeout: 15_000, interval: 200 })
  })

  it('in a linked worktree the lock left in the common git dir is found', async () => {
    const s = setup({ git: askingGit })
    const wt = join(s.T, 'wt')
    execFileSync(realGit, ['-C', s.clone, 'worktree', 'add', '-q', '--detach', wt])
    mkdirSync(join(wt, 'scripts'), { recursive: true })
    writeFileSync(join(wt, 'scripts/ci-runner.sh'), readFileSync(join(s.clone, 'scripts/ci-runner.sh'), 'utf8'))
    const lock = join(s.clone, '.git', 'packed-refs.lock')
    const r = await new Promise<{ code: number | null; err: string }>((res) => {
      const c = spawn('bash', [join(wt, 'scripts/ci-runner.sh'), 'plan'], {
        cwd: wt,
        env: {
          PATH: `${join(s.T, 'bin')}:${process.env.PATH}`,
          HOME: join(s.T, 'home'),
          TMPDIR: s.T,
          GH_TOKEN: 't',
          GITHUB_REPOSITORY: 'owner/talos-app',
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          INPUT_REF: 'main',
          GIT_FAKE_NET: 'no-term',
          GIT_FAKE_PIDS: join(s.T, 'wt.pids'),
          GIT_FAKE_LOCK: lock,
          CI_GIT_LIMIT: '1',
        },
      })
      let err = ''
      c.stderr.on('data', (d) => (err += d))
      c.on('exit', (code) => res({ code, err }))
    })
    expect(r.code, r.err).toBe(0)
    expect(r.err).toMatch(/it left .*packed-refs\.lock \(not removed/)
    expect(existsSync(lock)).toBe(true)
  })

  it('a fetch stopped at the limit that ignores TERM: its whole process group goes; a lock it left is named, not removed', async () => {
    const s = setup({ git: askingGit })
    const pids = join(s.T, 'git.pids')
    const lock = join(s.clone, '.git', 'shallow.lock')
    const r = await runAsync(s, 'plan', {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_REF: 'main',
      GIT_FAKE_NET: 'no-term',
      GIT_FAKE_PIDS: pids,
      GIT_FAKE_LOCK: lock,
    })
    expect(r.code, r.err).toBe(0)
    expect(dead(pids)).toBe(true)
    expect(r.err).toContain('stopped after 2s')
    expect(r.err).toMatch(/it left .*\.git\/shallow\.lock \(not removed/)
    expect(existsSync(lock)).toBe(true)
  })
})

// docs/CI-MACHINES.md, "Tools a test file needs": the plan says which tools each shard's machine has, so every machine deals the
// same piles. Lemnos has tmux; Delphi and Cyclops have what CI_TOOLS_DELPHI / CI_TOOLS_CYCLOPS say (unset: nothing).
describe('ci-runner.sh plan: shard_tools, the tools of the machine that runs each bridge shard', () => {
  it('every switch off: no shard_tools (Lemnos runs every rest file itself, as today)', () => {
    const s = setup()
    expect(outputs(s.run('plan', push(s.real)).out).shard_tools).toBe('')
  })
  it("a shard on a machine takes that machine's tools; a shard left on Lemnos takes tmux; unknown tools are dropped", () => {
    const s = setup()
    const p = (env: Record<string, string>) => outputs(s.run('plan', { ...push(s.real), ...env }).out).shard_tools
    expect(p({ CI_DELPHI: 'on', CI_CYCLOPS: 'on', CI_TOOLS_DELPHI: 'tmux' })).toBe('tmux|')
    expect(p({ CI_DELPHI: 'on', CI_CYCLOPS: 'on' })).toBe('|')
    expect(p({ CI_CYCLOPS: 'on' })).toBe('tmux|') // shard 1 stays on Lemnos
    expect(p({ CI_DELPHI: 'shadow', CI_TOOLS_DELPHI: 'tmux' })).toBe('tmux|tmux')
    // all shadow: each pile takes its machine's tools (the shadow runs preview what on would do)
    expect(p({ CI_DELPHI: 'shadow', CI_CYCLOPS: 'shadow' })).toBe('|')
    // mixed: a shadow machine's pile is the one Lemnos gates, so it takes Lemnos's tools
    expect(p({ CI_DELPHI: 'on', CI_CYCLOPS: 'shadow' })).toBe('|tmux')
    expect(p({ CI_DELPHI: 'on', CI_TOOLS_DELPHI: 'tmux,docker x', CI_CYCLOPS: 'on', CI_TOOLS_CYCLOPS: 'tmux' })).toBe(
      'tmux|tmux',
    )
  })
})

describe('ci-runner.sh run on a part machine', () => {
  it('a part machine runs its parts under ci-part/, on the planned commit', () => {
    const s = setup()
    const r = s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_RUN_JOBS: 'bridge-shard-1,vitest' })
    expect(r.code, r.err).toBe(0)
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --jobs bridge-shard-1,vitest\n`)
    expect(s.called()).toContain('CI_STATUS_PREFIX=ci-part\n')
  })

  it("on the nightly and a dispatch a part runs --full, as check's own Vitest does there", () => {
    const s = setup()
    s.run('run', {
      GITHUB_EVENT_NAME: 'schedule',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: s.real,
      CI_PLAN_SHA: s.real,
      CI_RUN_JOBS: 'vitest',
      TALOS_CI_SCHEDULE_QUIET_HOURS: 'off', // the time of day decides nothing here
    })
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full --jobs vitest\n`)
  })

  it('a part machine that starts after check was answered in this attempt tests nothing', () => {
    const s = setup()
    s.rows([`local-ci/check\tsuccess\t${ATTEMPT}lemnos\tpassed on ci-runner in 400s`])
    const r = s.run('run', {
      ...push(s.real),
      CI_PLAN_SHA: s.real,
      CI_RUN_JOBS: 'vitest',
      CI_ATTEMPT_URL: ATTEMPT,
      CI_STATUS_URL: `${ATTEMPT}delphi`,
    })
    expect(r.code).toBe(0)
    expect(r.out).toContain('check is already answered in this attempt')
    expect(s.called()).toBe('')
  })

  it('Lemnos gets the planned commit and the parts to fold in; GITHUB_RUN_ID becomes CI_RUN_ID', () => {
    const s = setup()
    s.run('run', {
      ...push(s.real),
      CI_PLAN_SHA: s.real,
      CI_REMOTE_PARTS: 'bridge-shard-2:cyclops',
      GITHUB_RUN_ID: '9',
    })
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real}\n`)
    expect(s.called()).toContain('CI_REMOTE_PARTS=bridge-shard-2:cyclops\n')
    expect(s.called()).toContain('CI_RUN_ID=9\n')
  })

  it('a planned commit that is not a full sha is refused', () => {
    const s = setup()
    expect(s.run('run', { ...push(s.real), CI_PLAN_SHA: 'abc1234' }).code).toBe(1)
  })
})

describe('ci-runner.sh run: the planned commit is the one tested, and nothing is guessed', () => {
  it('a dispatch tests the planned commit, not the branch name, which may have moved since plan', () => {
    const s = setup()
    s.run('run', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main', CI_PLAN_SHA: s.real })
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real}\n`)
    expect(s.called()).not.toContain('--full')
  })

  it('a plain dispatch is not --full; a release dispatch (CI_RELEASE=1) is, and so is a part machine of it', () => {
    const s = setup()
    s.run('run', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main', CI_PLAN_SHA: s.real, CI_RELEASE: '1' })
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full\n`)
    const p = setup()
    p.run('run', {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_REF: 'main',
      CI_PLAN_SHA: p.real,
      CI_RUN_JOBS: 'vitest',
    })
    expect(p.called()).not.toContain('--full')
    const q = setup()
    q.run('run', {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_REF: 'main',
      CI_PLAN_SHA: q.real,
      CI_RUN_JOBS: 'vitest',
      CI_RELEASE: '1',
    })
    expect(q.called()).toContain('--full --jobs vitest')
  })

  it("a planned commit that is not the event's own is refused (a wiring mistake would test nothing)", () => {
    const s = setup()
    const r = s.run('run', { ...push(s.real), CI_PLAN_SHA: 'b'.repeat(40) })
    expect(r.code).toBe(1)
    expect(r.err).toContain('is not the pushed commit')
    expect(s.called()).toBe('')
  })

  it('a part machine needs the planned commit', () => {
    const s = setup()
    expect(s.run('run', { ...push(s.real), CI_RUN_JOBS: 'vitest' }).code).toBe(1)
    expect(s.called()).toBe('')
  })

  it('an attempt link that does not end in # is refused (attempts/1 would also match attempts/10)', () => {
    const s = setup()
    const r = s.run('run', {
      ...push(s.real),
      CI_PLAN_SHA: s.real,
      CI_RUN_JOBS: 'vitest',
      CI_ATTEMPT_URL: 'https://example.test/r/runs/9/attempts/1',
    })
    expect(r.code).toBe(1)
  })

  it('a PR part machine is refused: nothing is run for a PR', () => {
    const s = setup()
    const pr = {
      GITHUB_EVENT_NAME: 'pull_request',
      PR_NUMBER: '12',
      PR_HEAD_SHA: s.real,
      PR_HEAD_REPO: 'owner/talos-app',
    }
    expect(s.run('run', { ...pr, CI_PLAN_SHA: s.real, CI_RUN_JOBS: 'bridge-shard-2' }).code).toBe(1)
    expect(s.called()).toBe('')
  })
})

describe("ci-runner.sh preflight: the owner's Mac, before anything of the run is set up", () => {
  const wall = (T: string) => {
    const home = join(T, 'owner-home')
    const tmux = join(T, 'tmux-x')
    mkdirSync(home)
    mkdirSync(tmux)
    chmodSync(home, 0o000)
    chmodSync(tmux, 0o000)
    return {
      CI_OWNER_MACHINE: '1',
      CI_LIVE_OWNER: userInfo().username,
      CI_LIVE_HOME: home,
      CI_LIVE_TMUX: tmux,
      // the system's tools minus claude and chronos: a machine with /usr/bin/claude (Titan's WSL) must not trip the wall here
      PATH: `${join(T, 'bin')}:${systemPathWithout(T, ['claude', 'chronos'])}`,
    }
  }
  it('the wall is there: exit 0', () => {
    const s = setup({ dseditgroup: 'exit 67' })
    const r = s.run('preflight', { ...wall(s.T), CI_LOCAL_SCRIPT: s.local })
    expect(r.code, r.err).toBe(0)
  })
  it('any one condition broken: exit 1 with its reason (the same checks as ci-local.sh)', () => {
    const s = setup({ dseditgroup: 'exit 0' })
    const r = s.run('preflight', { ...wall(s.T), CI_LOCAL_SCRIPT: s.local })
    expect(r.code).toBe(1)
    expect(r.err).toContain('this user is in the admin group')
  })
  it('not the owner machine (no CI_OWNER_MACHINE=1): nothing to check', () => {
    const s = setup({ dseditgroup: 'exit 0' })
    expect(s.run('preflight', { CI_LOCAL_SCRIPT: s.local }).code).toBe(0)
  })
})

describe('ci-runner.sh plan: a part is never handed to a machine that is not online (scripts/ci-runner/online.sh)', () => {
  const on = { CI_DELPHI: 'on', CI_CYCLOPS: 'on' }
  const all = [
    'online\tself-hosted,macOS,ARM64,talos-ci',
    'online\tself-hosted,macOS,ARM64,talos-ci-delphi',
    'online\tself-hosted,macOS,ARM64,talos-ci-cyclops',
  ]
  it('both machines online: both get their part', () => {
    const s = setup()
    s.runners(all)
    const r = s.run('plan', { ...push(s.real), ...on })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ delphi: 'bridge-shard-1,vitest', cyclops: 'bridge-shard-2' })
    expect(r.err).not.toContain('is online')
  })

  it('Delphi offline: no part goes to it, and the plan says why', () => {
    const s = setup()
    s.runners(all.map((l) => (l.endsWith('talos-ci-delphi') ? l.replace('online', 'offline') : l)))
    const r = s.run('plan', { ...push(s.real), ...on })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ delphi: '', cyclops: 'bridge-shard-2' })
    expect(r.err).toContain(
      'plan: CI_DELPHI=on, but no runner labelled talos-ci-delphi is online (its runner is offline)',
    )
  })

  it('the runners cannot be read (a 403): nothing goes to another machine, and the line says it could not be read', () => {
    const s = setup()
    s.runnersFail()
    const r = s.run('plan', { ...push(s.real), ...on })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ delphi: '', cyclops: '', remote_parts: '' })
    expect(r.err).toContain('the runners list could not be read (gh api exit 1)')
  })

  it("no token at all: this Mac's login of the repository owner is read by name; none: nothing goes", () => {
    const s = setup()
    s.runners(all)
    const r = s.run('plan', { ...push(s.real), ...on, GH_TOKEN: '', GH_FAKE_LOGIN_TOKEN: 'owner-token' })
    expect(outputs(r.out)).toMatchObject({ delphi: 'bridge-shard-1,vitest' })
    expect(s.runnerCalls()).toContain('GH_TOKEN=owner-token')
    const n = setup()
    n.runners(all)
    const r2 = n.run('plan', { ...push(n.real), ...on, GH_TOKEN: '', GH_FAKE_LOGIN_TOKEN: '' })
    expect(outputs(r2.out)).toMatchObject({ delphi: '' })
    expect(r2.err).toContain('no token')
  })

  it('a machine with no runner in the repository (Delphi, Cyclops) is not handed a shard; one that is online still is', () => {
    const s = setup()
    s.runners(['online\tself-hosted,macOS,ARM64,talos-ci', 'online\tself-hosted,macOS,ARM64,talos-ci-cyclops'])
    const r = s.run('plan', { ...push(s.real), CI_DELPHI: 'on', CI_CYCLOPS: 'on' })
    const o = outputs(r.out)
    expect(o.delphi).toBe('')
    expect(o.cyclops).toBe('bridge-shard-2')
    expect(o.remote_parts).toBe('bridge-shard-2:cyclops')
    expect(r.err).toContain('CI_DELPHI=on, but no runner labelled talos-ci-delphi is online')
  })

  it('every switch off: the runners are not asked at all ', () => {
    const s = setup()
    const r = s.run('plan', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main', INPUT_JOBS: 'mod' })
    expect(r.code, r.err).toBe(0)
    expect(s.runnerCalls()).toBe('')
  })

  it('CI_RUNNERS_TOKEN wins over GH_TOKEN; with neither, the owner is asked for by name (gh auth token --user owner)', () => {
    const s = setup()
    s.runners(all)
    s.run('plan', { ...push(s.real), ...on, CI_RUNNERS_TOKEN: 'runners-token', GH_TOKEN: 'job-token' })
    expect(s.runnerCalls()).toContain('GH_TOKEN=runners-token')
    expect(s.authCalls()).toBe('')
    const n = setup()
    n.runners(all)
    n.run('plan', { ...push(n.real), ...on, GH_TOKEN: '', GH_FAKE_LOGIN_TOKEN: 'owner-token' })
    expect(n.authCalls()).toContain('auth token --hostname github.com --user owner')
  })

  it('an answer that is not had within the limit is an unreadable list: nothing goes, an annotation says so', () => {
    const s = setup()
    s.runners(all)
    s.runnersSlow()
    const r = s.run('plan', { ...push(s.real), ...on, CI_ONLINE_TIMEOUT_S: '1' })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ delphi: '' })
    expect(r.err).toContain(
      '::warning::plan: CI_DELPHI=on, but no runner labelled talos-ci-delphi is online (the runners list could not be read (gh api exit 142))',
    )
  })

  it('two runners with one label, one offline: the label is online; labels match without regard to case', () => {
    const s = setup()
    s.runners(['offline\tself-hosted,macOS,ARM64,talos-ci-delphi', 'online\tself-hosted,macOS,ARM64,Talos-CI-Delphi'])
    const r = s.run('plan', { ...push(s.real), CI_DELPHI: 'on' })
    expect(outputs(r.out)).toMatchObject({ delphi: 'bridge-shard-1,vitest' })
  })

  it('a dispatch that lists only some jobs plans no part either way', () => {
    const s = setup()
    s.runners(all)
    const r = s.run('plan', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main', INPUT_JOBS: 'mod', ...on })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ delphi: '', cyclops: '' })
  })

  it('the hostile nightly hands nothing anywhere and asks nothing', () => {
    const s = setup()
    const r = s.run('plan', { ...push(s.real), ...on, CI_HOSTILE: '1' })
    expect(outputs(r.out)).toMatchObject({ delphi: '', cyclops: '', remote_parts: '' })
    expect(s.runnerCalls()).toBe('')
  })
})

// Quick checks per push and the nightly's lanes (docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)"): both are armed only by the
// repository variables CI_PUSH_MODE=quick and CI_NIGHTLY_LANES=on. Unset, the plan and the run are the ones every describe above pins.
describe('quick pushes and the nightly lanes (CI_PUSH_MODE, CI_NIGHTLY_LANES)', () => {
  const nightly = (s: { real: string }) => ({ ...push(s.real), GITHUB_EVENT_NAME: 'schedule' })
  const everySwitchOn = { CI_DELPHI: 'on', CI_CYCLOPS: 'on' }
  // today's plan, as the script at the base of this change prints it (every key, in order), with the switches above all off
  const today = (sha: string) =>
    [`sha=${sha}`, 'remote_parts=', 'delphi=', 'cyclops=', 'shard_tools=', 'lanes=', ''].join('\n')

  it("both variables unset (or empty, or off): the plan of a push, a nightly and a dispatch is byte for byte today's", () => {
    const s = setup()
    for (const ev of [
      push(s.real),
      nightly(s),
      { ...push(s.real), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main' },
    ]) {
      for (const vars of [{}, { CI_PUSH_MODE: '', CI_NIGHTLY_LANES: '' }, { CI_NIGHTLY_LANES: 'off' }]) {
        const r = s.run('plan', { ...ev, ...vars })
        expect(r.code, r.err).toBe(0)
        expect(r.out, JSON.stringify([ev.GITHUB_EVENT_NAME, vars])).toBe(today(s.real))
      }
    }
    // with a switch on, lanes stays empty unless the nightly's lanes are armed
    const on = s.run('plan', { ...push(s.real), CI_DELPHI: 'on' })
    expect(outputsAll(on.out).lanes).toBe('')
  })

  it("an unknown value is a warning and the plan is today's", () => {
    const s = setup()
    const r = s.run('plan', { ...nightly(s), CI_PUSH_MODE: 'fast', CI_NIGHTLY_LANES: 'yes' })
    expect(r.out).toBe(today(s.real))
    expect(r.err).toContain("CI_PUSH_MODE 'fast' is not quick")
    expect(r.err).toContain("CI_NIGHTLY_LANES 'yes' is not on or off")
  })

  it('CI_PUSH_MODE=quick: a push to main plans nothing for any machine, whatever the other switches say', () => {
    const s = setup()
    const r = s.run('plan', { ...push(s.real), ...everySwitchOn, CI_PUSH_MODE: 'quick' })
    expect(r.code, r.err).toBe(0)
    expect(r.out).toBe(today(s.real))
    // the same switches without it do send work away (the control: the test could not pass on a plan that sends nothing anyway)
    expect(outputsAll(s.run('plan', { ...push(s.real), ...everySwitchOn }).out)).toMatchObject({
      delphi: 'bridge-shard-1,vitest',
      cyclops: 'bridge-shard-2',
    })
  })

  it("CI_PUSH_MODE=quick leaves a dispatch (the release's full run) and the hostile nightly alone", () => {
    const s = setup()
    const dispatch = { ...push(s.real), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main' }
    expect(s.run('plan', { ...dispatch, CI_PUSH_MODE: 'quick' }).out).toBe(s.run('plan', dispatch).out)
    const hostile = { ...nightly(s), CI_HOSTILE: '1' }
    expect(s.run('plan', { ...hostile, CI_PUSH_MODE: 'quick', CI_NIGHTLY_LANES: 'on' }).out).toBe(
      s.run('plan', hostile).out,
    )
  })

  it('CI_NIGHTLY_LANES=on: the nightly sends nothing to Delphi or Cyclops, and plans its lanes (lanes=1) for nightly-verdict', () => {
    const s = setup()
    const r = s.run('plan', { ...nightly(s), ...everySwitchOn, CI_NIGHTLY_LANES: 'on' })
    expect(r.code, r.err).toBe(0)
    expect(outputsAll(r.out)).toEqual({ ...outputsAll(today(s.real)), lanes: '1' })
    // a push, with the lanes armed and no quick mode, is the plan of a push (the control for the schedule-only rule)
    expect(outputsAll(s.run('plan', { ...push(s.real), ...everySwitchOn, CI_NIGHTLY_LANES: 'on' }).out)).toMatchObject({
      delphi: 'bridge-shard-1,vitest',
      cyclops: 'bridge-shard-2',
      lanes: '',
    })
  })

  it('issue 437: only the nightly plans its lanes: a push, a plain dispatch and the hostile run never set lanes', () => {
    const s = setup()
    const on = { ...everySwitchOn, CI_NIGHTLY_LANES: 'on' }
    for (const ev of [
      push(s.real),
      { ...push(s.real), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main' },
      { ...nightly(s), CI_HOSTILE: '1' },
    ]) {
      const r = s.run('plan', { ...ev, ...on })
      expect(r.code, r.err).toBe(0)
      expect(outputsAll(r.out).lanes, JSON.stringify(ev)).toBe('')
    }
    // the control: the nightly does
    expect(outputsAll(s.run('plan', { ...nightly(s), ...on }).out).lanes).toBe('1')
  })

  it('a nightly dispatched by hand (nightly=nightly) is the nightly: it runs the lanes too', () => {
    const s = setup()
    const r = s.run('plan', {
      ...push(s.real),
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      CI_DISPATCH_NIGHTLY: 'nightly',
      ...everySwitchOn,
      CI_NIGHTLY_LANES: 'on',
    })
    expect(outputsAll(r.out)).toMatchObject({ delphi: '', cyclops: '', lanes: '1' })
  })

  it('the lanes are Mac lanes: they are planned whatever runners are online, even with none readable', () => {
    const s = setup()
    s.runners(['online\tself-hosted,macOS,ARM64,talos-ci'])
    expect(outputsAll(s.run('plan', { ...nightly(s), CI_NIGHTLY_LANES: 'on' }).out).lanes).toBe('1')
    const u = setup()
    u.runnersFail()
    expect(outputsAll(u.run('plan', { ...nightly(u), CI_NIGHTLY_LANES: 'on' }).out).lanes).toBe('1')
  })

  it('a nightly that skips itself (a dispatched nightly of the day already ran) plans no lane either', () => {
    const s = setup()
    const day = new Date()
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    mkdirSync(join(s.T, 'home/.cache/talos-ci/nightly-dispatch'), { recursive: true })
    writeFileSync(join(s.T, `home/.cache/talos-ci/nightly-dispatch/nightly-${date}`), '')
    const o = outputsAll(s.run('plan', { ...nightly(s), CI_NIGHTLY_LANES: 'on' }).out)
    expect(o).toMatchObject({ lanes: '', delphi: '', cyclops: '' })
  })

  describe('run: what the Mac is told', () => {
    const lemnos = (s: { real: string }, ev: Record<string, string>, extra: Record<string, string> = {}) => ({
      ...ev,
      CI_PLAN_SHA: s.real,
      TALOS_CI_SCHEDULE_QUIET_HOURS: 'off',
      ...extra,
    })
    it('a push in quick mode runs ci-local.sh --quick for the pushed commit; unset, it is the plain run', () => {
      const s = setup()
      expect(s.run('run', lemnos(s, push(s.real), { CI_PUSH_MODE: 'quick' })).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --quick\n`)
      expect(s.run('run', lemnos(s, push(s.real))).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real}\n`)
      expect(s.called()).not.toContain('--quick')
    })
    it("a dispatch is never quick: the release's full run (CI_RELEASE=1); a plain dispatch is not full", () => {
      const p = setup()
      const plain = { ...push(p.real), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: p.real }
      expect(p.run('run', lemnos(p, plain, { CI_PUSH_MODE: 'quick' })).code).toBe(0)
      expect(p.called()).not.toContain('--full')
      expect(p.called()).not.toContain('--quick')
      const s = setup()
      const d = { ...push(s.real), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: s.real, CI_RELEASE: '1' }
      expect(s.run('run', lemnos(s, d, { CI_PUSH_MODE: 'quick' })).code).toBe(0)
      expect(s.called()).toContain(`--full\n`)
      expect(s.called()).not.toContain('--quick')
    })
    it('the nightly with the lanes armed: the Mac runs check, desktop and mobile, --full, with the release dry run forced on', () => {
      const s = setup()
      expect(s.run('run', lemnos(s, nightly(s), { CI_NIGHTLY_LANES: 'on' })).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full --jobs check,desktop,mobile\n`)
      expect(s.called()).toContain('TALOS_FUZZ_MS=60000\n')
      expect(s.called()).toContain('TALOS_RELEASE_DRYRUN=1\n')
    })
    it("unarmed, the nightly is today's: --full, no --jobs, no dry-run switch", () => {
      const s = setup()
      expect(s.run('run', lemnos(s, nightly(s))).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full\n`)
      expect(s.called()).toContain('TALOS_RELEASE_DRYRUN=\n')
    })
    it('a part machine keeps its own --jobs (never a second one), and gets no dry-run switch; the hostile nightly is untouched', () => {
      const s = setup()
      const part = lemnos(s, nightly(s), { CI_NIGHTLY_LANES: 'on', CI_RUN_JOBS: 'vitest' })
      expect(s.run('run', part).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full --jobs vitest\n`)
      expect(s.called()).toContain('CI_STATUS_PREFIX=ci-part\n')
      expect(s.called()).toContain('TALOS_RELEASE_DRYRUN=\n')
      expect(s.run('run', lemnos(s, nightly(s), { CI_NIGHTLY_LANES: 'on', CI_HOSTILE: '1' })).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full\n`)
    })
  })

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
    it('every lane passed: exit 0, and the verdict says so', () => {
      const s = setup()
      s.rows(allOk())
      const r = s.run('nightly-verdict', env(s))
      expect(r.code, r.err + r.out).toBe(0)
      expect(r.out).toContain('every lane passed')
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
    it('a lane with no status of this run at all (its job never started) is not tested', () => {
      const s = setup()
      s.rows(allOk().filter((l) => !l.startsWith('nightly-ci/mobile')))
      const r = s.run('nightly-verdict', env(s))
      expect(r.code).toBe(1)
      expect(r.out).toMatch(/nightly-ci\/mobile.*no status of this run/)
    })
    it("the newest status of this run decides (a later pass replaces an earlier error), and another run's or another id's status is none of this run's", () => {
      const s = setup()
      s.rows([
        `nightly-ci/mobile\tsuccess\t${RUN}/attempts/2#lemnos\tpassed on ci-runner in 900s`,
        `nightly-ci/mobile\terror\t${RUN}/attempts/1#lemnos\tnot tested: RUNNER: x`,
        ...allOk().filter((l) => !l.startsWith('nightly-ci/mobile')),
      ])
      expect(s.run('nightly-verdict', env(s)).code).toBe(0)
      const t = setup()
      t.rows([
        `nightly-ci/mobile\tsuccess\thttps://example.test/r/actions/runs/99/attempts/1#lemnos\tother run`,
        ...allOk().filter((l) => !l.startsWith('nightly-ci/mobile')),
      ])
      expect(t.run('nightly-verdict', env(t)).code).toBe(1) // run 99 is not run 9
    })
    it('only the nightly has lanes: a push or the hostile run is never judged', () => {
      const s = setup()
      s.rows([])
      expect(s.run('nightly-verdict', env(s, { GITHUB_EVENT_NAME: 'push' })).code).toBe(0)
      expect(s.run('nightly-verdict', env(s, { CI_HOSTILE: '1' })).code).toBe(0)
    })
    it('statuses that cannot be read fail the step: no verdict is never a green one', () => {
      const s = setup({ gh: 'exit 1' })
      expect(s.run('nightly-verdict', env(s)).code).toBe(1)
    })
  })
})
