// scripts/ci-runner.sh for the split over machines (docs/CI-MACHINES.md, phase A step 3): `plan` (which machine runs what, from
// the repository's switches), `run` for a part or report-only machine, `fallback` (Lemnos takes a gating job another machine did
// not answer) and `preflight` (the owner's Mac). Run for real, with a fake ci-local.sh that writes down how it was called and a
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
  copyRunnerMainQueue(join(clone, 'scripts')) // the part ci-runner.sh sources for run and fallback
  mkdirSync(join(clone, '.github/workflows'), { recursive: true }) // the bun pin is read from ci.yml
  const ciYml = readFileSync(join(here, '../.github/workflows/ci.yml'), 'utf8')
  writeFileSync(join(clone, '.github/workflows/ci.yml'), ciYml)
  const calls = join(T, 'calls')
  const fakeLocal = join(T, 'fake-ci-local.sh')
  writeFileSync(
    fakeLocal,
    `#!/bin/bash
{ echo "args: $*"; for v in CI_STATUS_PREFIX CI_REMOTE_PARTS CI_REMOTE_JOBS CI_ATTEMPT_URL CI_RUN_ID CI_STATUS_URL TALOS_FUZZ_MS CI_FALLBACK_NOTES CI_BROWSER_MAC_PART CI_PUSH_BEFORE CI_BROWSER_E2E_PART CI_BROWSER_E2E_WAIT CI_BROWSER_E2E_SHADOW CI_PART_E2E_WORKERS CI_CHECK_PART CI_CHECK_WAIT CI_WORKERS CI_TITAN_PART CI_BROWSER_LINUX TALOS_RELEASE_DRYRUN; do echo "$v=\${!v}"; done; } > "${calls}"\n`,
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
      for l in talos-ci talos-ci-delphi talos-ci-cyclops talos-ci-report talos-ci-linux talos-ci-linux-b; do printf 'online\tself-hosted,%s\n' "$l"; done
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
// The plans of the older describes are about image, the e2e part and check: browser's own fields (it is Titan's since 2026-12-05,
// see the last describe) are taken out so those tests keep saying what they always said.
const outputs = (out: string) => {
  const o = outputsAll(out)
  delete o.browser_titan
  o.remote_jobs = (o.remote_jobs ?? '')
    .split(',')
    .filter((j) => j && j !== 'browser')
    .join(',')
  delete o.browser_remote
  return o
}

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

  it('CI_RUN_JOBS holds only the part and report-only jobs, of one kind', () => {
    const s = setup()
    for (const ok of ['bridge-shard-1,vitest', 'bridge-shard-2', 'linux', 'image', 'browser', 'browser-e2e', 'check'])
      expect(s.run('guard', { ...push(SHA), CI_RUN_JOBS: ok }).code, ok).toBe(0)
    for (const bad of [
      'check,vitest',
      'check,image',
      'vitest,linux',
      'x',
      'vitest,',
      'vitest;rm',
      'image,linux',
      'image,vitest',
      'image,browser',
      'browser,browser-mac',
      'mod',
      // (browser alone is Titan's own job since 2026-12-05; browser-mac stays gone)
      'browser-mac',
      'browser-e2e,image',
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
      hestia: '',
      titan: '',
      titan_prefix: '',
      remote_jobs: '',
      fallback: '',
      browser_e2e: '',
      e2e_wait: '',
      shard_tools: '',
      check_titan: '',
      check_wait: '',
      linux_label: '',
    })
  })

  it('a scheduled run on a day a dispatched nightly of its kind started plans nothing for other machines; another kind still plans', () => {
    const s = setup()
    const on = { CI_DELPHI: 'on', CI_CYCLOPS: 'on', CI_HESTIA: 'on', CI_TITAN_IMAGE: 'on' }
    const sched = { ...push(s.real), GITHUB_EVENT_NAME: 'schedule', ...on }
    const day = new Date()
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    const marker = (kind: string) => {
      mkdirSync(join(s.T, 'home/.cache/talos-ci/nightly-dispatch'), { recursive: true })
      writeFileSync(join(s.T, `home/.cache/talos-ci/nightly-dispatch/${kind}-${date}`), '')
    }
    expect(outputs(s.run('plan', sched).out)).toMatchObject({ hestia: 'linux', titan: 'image', remote_jobs: 'image' })
    marker('nightly')
    const r = s.run('plan', sched)
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({
      sha: s.real,
      remote_parts: '',
      delphi: '',
      cyclops: '',
      hestia: '',
      titan: '',
      remote_jobs: '',
      fallback: '',
    })
    // the hostile schedule has no marker of its own kind: unaffected (and it plans nothing anyway); the dispatched one plans as before
    expect(
      outputs(s.run('plan', { ...sched, GITHUB_EVENT_NAME: 'workflow_dispatch', CI_DISPATCH_NIGHTLY: 'nightly' }).out),
    ).toMatchObject({
      hestia: 'linux',
      titan: 'image',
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

  it('Hestia on: the report-only Linux job; any other value is off', () => {
    const s = setup()
    expect(outputs(s.run('plan', { ...push(s.real), CI_HESTIA: 'on' }).out).hestia).toBe('linux')
    for (const v of ['yes', 'ON', ''])
      expect(outputs(s.run('plan', { ...push(s.real), CI_HESTIA: v, CI_DELPHI: v }).out), v).toMatchObject({
        hestia: '',
        delphi: '',
      })
    // Hestia is report-only: it has no shadow mode
    expect(outputs(s.run('plan', { ...push(s.real), CI_HESTIA: 'shadow' }).out).hestia).toBe('')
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
      expect(r.err).toMatch(/ci-runner: git fetch of \S*origin\.git (stopped after 2s|failed)/)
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
    expect(r.err).toMatch(/it left \S*packed-refs\.lock \(not removed/)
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
    expect(r.err).toMatch(/it left \S*\.git\/shallow\.lock \(not removed/)
    expect(existsSync(lock)).toBe(true)
  })
})

// Phase B (docs/CI-MACHINES.md): Titan runs `image`. CI_TITAN_IMAGE=shadow: Titan posts report-ci/image and Lemnos still runs
// local-ci/image; on: Titan's local-ci/image is the one, Lemnos leaves image out and takes it over if Titan does not answer.
// CI_TITAN_BROWSER is phase C: it changes nothing yet.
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

describe('ci-runner.sh plan: Titan runs image (phase B)', () => {
  it('CI_TITAN_IMAGE=on: image goes to Titan under local-ci/, Lemnos leaves it out and falls back to it', () => {
    const s = setup()
    const o = outputs(s.run('plan', { ...push(s.real), CI_TITAN_IMAGE: 'on' }).out)
    expect(o).toMatchObject({ titan: 'image', titan_prefix: 'local-ci', remote_jobs: 'image', fallback: 'titan:image' })
  })

  it('CI_TITAN_IMAGE=shadow: Titan runs it too, as report-ci/image; Lemnos keeps its own and takes nothing over', () => {
    const s = setup()
    const o = outputs(s.run('plan', { ...push(s.real), CI_TITAN_IMAGE: 'shadow' }).out)
    expect(o).toMatchObject({ titan: 'image', titan_prefix: 'report-ci', remote_jobs: '', fallback: '' })
  })

  it('any other value is off', () => {
    const s = setup()
    for (const v of ['', 'ON', 'yes', 'shadow ']) {
      const o = outputs(s.run('plan', { ...push(s.real), CI_TITAN_IMAGE: v }).out)
      expect(o, JSON.stringify(v)).toMatchObject({ titan: '', titan_prefix: '', remote_jobs: '', fallback: '' })
    }
  })

  it('a dispatch: image goes to Titan only when its job list has image (or is empty)', () => {
    const s = setup()
    const d = (jobs: string) =>
      outputs(
        s.run('plan', {
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          INPUT_REF: 'main',
          INPUT_JOBS: jobs,
          CI_TITAN_IMAGE: 'on',
        }).out,
      )
    expect(d('mod')).toMatchObject({ titan: '', remote_jobs: '', fallback: '' })
    expect(d('mod,image')).toMatchObject({ titan: 'image', remote_jobs: 'image', fallback: 'titan:image' })
    expect(d('')).toMatchObject({ titan: 'image', remote_jobs: 'image' })
  })
})

describe('ci-runner.sh plan: the e2e packages on Titan (phase C revised, CI_TITAN_BROWSER)', () => {
  const plan = (s: { real: string; run: ReturnType<typeof setup>['run'] }, env: Record<string, string>) => {
    const r = s.run('plan', { ...push(s.real), ...env })
    return { o: outputs(r.out), err: r.err, code: r.code }
  }
  it("off (unset or 'off'): today's plan exactly, with or without image on Titan", () => {
    const s = setup()
    for (const v of [undefined, 'off']) {
      const env = v === undefined ? {} : { CI_TITAN_BROWSER: v }
      expect(plan(s, env).o).toEqual(plan(s, {}).o)
      expect(plan(s, env).o).toMatchObject({ titan: '', remote_jobs: '', fallback: '', browser_e2e: '', e2e_wait: '' })
      expect(plan(s, { ...env, CI_TITAN_IMAGE: 'on' }).o).toMatchObject({
        titan: 'image',
        titan_prefix: 'local-ci',
        remote_jobs: 'image',
        fallback: 'titan:image',
        browser_e2e: '',
      })
      expect(plan(s, env).err).not.toContain('CI_TITAN_BROWSER')
      // a wait alone moves nothing
      expect(plan(s, { ...env, CI_BROWSER_E2E_WAIT: '300' }).o).toEqual(plan(s, {}).o)
    }
  })

  // Since 2026-12-05 the whole browser job is Titan's (CI_BROWSER_HOST), so the e2e part has nothing to fold into: on a push, the
  // nightly and a dispatch these modes plan no part (a part beside browser-titan would only load Titan twice). The hostile nightly,
  // whose browser stays on Lemnos, still has its report-only copy (below, and in ci-hostile.test.ts).
  it('e2e-shadow: no part on a push any more (browser is whole on Titan); the hostile nightly keeps its report-only copy', () => {
    const s = setup()
    for (const w of [undefined, '300']) {
      const r = plan(s, { CI_TITAN_BROWSER: 'e2e-shadow', ...(w ? { CI_BROWSER_E2E_WAIT: w } : {}) })
      expect(r.o).toMatchObject({ titan: '', browser_e2e: '', e2e_wait: '', remote_jobs: '', fallback: '' })
      expect(r.err).toBe('')
    }
    // beside image on Titan: each keeps its own mode, and the fallback is image's alone
    expect(plan(s, { CI_TITAN_BROWSER: 'e2e-shadow', CI_TITAN_IMAGE: 'on' }).o).toMatchObject({
      titan: 'image',
      titan_prefix: 'local-ci',
      browser_e2e: '',
      remote_jobs: 'image',
      fallback: 'titan:image',
    })
    const h = plan(s, { CI_TITAN_BROWSER: 'e2e-shadow', CI_HOSTILE: '1', CI_TITAN_HOSTILE: 'shadow' })
    expect(h.o).toMatchObject({ browser_e2e: 'report-ci', remote_jobs: '' })
  })

  it('e2e with a positive wait: no part either on a push (browser is whole on Titan), whatever the wait', () => {
    const s = setup()
    for (const [w, n] of [
      ['300', '300'],
      ['090', '90'],
      ['1', '1'],
    ]) {
      const r = plan(s, { CI_TITAN_BROWSER: 'e2e', CI_BROWSER_E2E_WAIT: w as string })
      expect(r.o, `${w} ${n}`).toMatchObject({
        browser_e2e: '',
        e2e_wait: '',
        remote_jobs: '',
        fallback: '',
        remote_parts: '',
      })
      expect(r.err, w).toBe('')
    }
    expect(plan(s, { CI_TITAN_BROWSER: 'e2e', CI_BROWSER_E2E_WAIT: '300', CI_TITAN_IMAGE: 'on' }).o).toMatchObject({
      titan: 'image',
      browser_e2e: '',
      remote_jobs: 'image',
      fallback: 'titan:image',
    })
  })

  it('e2e without a positive CI_BROWSER_E2E_WAIT: browser runs everything on Lemnos (off), and one plain line says so', () => {
    const s = setup()
    const off = plan(s, {}).o
    const r = plan(s, { CI_TITAN_BROWSER: 'e2e' })
    expect(r.code).toBe(0)
    expect(r.o).toEqual(off)
    expect(r.err).toContain(
      'CI_TITAN_BROWSER=e2e but CI_BROWSER_E2E_WAIT is not set; browser runs everything on Lemnos\n',
    )
    for (const w of ['0', '000', 'x', '15m', '-5', ' 300', '1234567']) {
      const b = plan(s, { CI_TITAN_BROWSER: 'e2e', CI_BROWSER_E2E_WAIT: w })
      expect(b.code, w).toBe(0)
      expect(b.o, w).toEqual(off)
      expect(b.err, w).toContain('browser runs everything on Lemnos')
    }
    expect(plan(s, { CI_TITAN_BROWSER: 'e2e', CI_TITAN_IMAGE: 'on' }).o).toEqual(plan(s, { CI_TITAN_IMAGE: 'on' }).o)
  })

  it("an unknown value is off, and the log says so; step 6's whole-browser values (shadow, on) are unknown now", () => {
    const s = setup()
    const off = plan(s, {}).o
    for (const v of ['shadow', 'on', 'ON', 'yes', 'e2e ', 'E2E', 'true']) {
      const r = plan(s, { CI_TITAN_BROWSER: v, CI_BROWSER_E2E_WAIT: '300', CI_TITAN_BROWSER_DEADLINE: '1500' })
      expect(r.code, v).toBe(0)
      expect(r.o, v).toEqual(off)
      expect(r.err, v).toContain(`CI_TITAN_BROWSER '${v}' is not off, e2e-shadow or e2e; taken as off`)
    }
  })

  it('a dispatch: no part whatever its job list says (browser, when listed, is Titan whole)', () => {
    const s = setup()
    const d = (jobs: string, mode: string) =>
      outputs(
        s.run('plan', {
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          INPUT_REF: 'main',
          INPUT_JOBS: jobs,
          CI_TITAN_BROWSER: mode,
          CI_BROWSER_E2E_WAIT: '300',
        }).out,
      )
    for (const mode of ['e2e', 'e2e-shadow']) {
      expect(d('mod', mode), mode).toMatchObject({ browser_e2e: '', e2e_wait: '' })
      expect(d('mod,browser', mode).browser_e2e, mode).toBe('')
      expect(d('', mode).browser_e2e, mode).toBe('')
    }
  })
})

describe('ci-runner.sh run on Titan, and Lemnos when image is on Titan', () => {
  const titan = (s: { real: string }, prefix: string, extra: Record<string, string> = {}) => ({
    ...push(s.real),
    CI_PLAN_SHA: s.real,
    CI_RUN_JOBS: 'image',
    CI_RUN_PREFIX: prefix,
    CI_ATTEMPT_URL: ATTEMPT,
    CI_STATUS_URL: `${ATTEMPT}titan`,
    ...extra,
  })

  it('on: Titan runs image under local-ci/ on the planned commit', () => {
    const s = setup()
    const r = s.run('run', titan(s, 'local-ci'))
    expect(r.code, r.err).toBe(0)
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --jobs image\n`)
    expect(s.called()).toContain('CI_STATUS_PREFIX=local-ci\n')
  })

  it('shadow: Titan runs image under report-ci/', () => {
    const s = setup()
    s.run('run', titan(s, 'report-ci'))
    expect(s.called()).toContain('CI_STATUS_PREFIX=report-ci\n')
  })

  it('a prefix that is neither, or none, is refused before anything runs', () => {
    const s = setup()
    for (const bad of ['', 'ci-part', 'x']) expect(s.run('run', titan(s, bad)).code, JSON.stringify(bad)).toBe(1)
    expect(s.called()).toBe('')
  })

  it("shadow, after Lemnos's own local-ci/image: still runs (its report is what shadow records)", () => {
    const s = setup()
    s.rows([`local-ci/image\tsuccess\t${ATTEMPT}lemnos\tpassed on ci-runner in 30s`])
    s.run('run', titan(s, 'report-ci'))
    expect(s.called()).toContain('--jobs image\n')
  })

  it('on, starting after Lemnos took image over in this attempt: tests nothing', () => {
    const s = setup()
    s.rows([`local-ci/image\tsuccess\t${ATTEMPT}lemnos\tpassed on ci-runner in 30s (fallback: titan did not answer)`])
    const r = s.run('run', titan(s, 'local-ci'))
    expect(r.code).toBe(0)
    expect(r.out).toContain('image is already answered in this attempt')
    expect(s.called()).toBe('')
  })

  it('CI_REMOTE_JOBS naming nyx is refused until the plan can send nyx to another machine (S1-1 deferred)', () => {
    const s = setup()
    for (const bad of ['image,nyx', 'nyx'])
      expect(s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_REMOTE_JOBS: bad }).code, bad).toBe(1)
  })

  it('Lemnos is told which jobs another machine runs (CI_REMOTE_JOBS); anything but image and browser, or no planned commit, is refused', () => {
    const s = setup()
    s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_REMOTE_JOBS: 'image' })
    expect(s.called()).toContain('CI_REMOTE_JOBS=image,browser\n') // and browser, which is never Lemnos's
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real}\n`) // no --jobs: Lemnos still plans its own skips
    // browser may join image (the 2026-12-05 move to Titan); the e2e part and the dropped browser-mac never go whole
    for (const bad of ['image,check', 'x', 'browser-mac', 'browser-e2e', 'image,mod'])
      expect(s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_REMOTE_JOBS: bad }).code, bad).toBe(1)
    expect(s.run('run', { ...push(s.real), CI_REMOTE_JOBS: 'image' }).code).toBe(1)
  })
})

// A Titan part that gates (image on, browser-e2e and check as ci-part) is told so (CI_TITAN_PART=1): its red is Linux's, said as "not
// tested" and reported to report-ci/, and Lemnos runs the part itself (ci-local.sh, report). Never a shadow, a shard or Lemnos's own.
describe('ci-runner.sh run: which runs are told they are a gating Titan part (CI_TITAN_PART)', () => {
  const run = (s: ReturnType<typeof setup>, jobs: string, prefix: string) =>
    s.run('run', {
      ...push(s.real),
      CI_PLAN_SHA: s.real,
      CI_RUN_JOBS: jobs,
      CI_RUN_PREFIX: prefix,
      CI_ATTEMPT_URL: ATTEMPT,
      CI_STATUS_URL: `${ATTEMPT}titan`,
    })
  // one test for each run: six ci-runner runs in one test took 40 s under the push gate's load, over the 30 s of a test
  it.each([
    ['image', 'local-ci', true],
    ['browser-e2e', 'ci-part', true],
    ['check', 'ci-part', true],
    ['image', 'report-ci', false],
    ['browser-e2e', 'report-ci', false],
    ['check', 'report-ci', false],
  ] as const)('%s under %s/ is %s told it is a gating Titan part (CI_TITAN_PART)', (jobs, prefix, told) => {
    const s = setup()
    expect(run(s, jobs, prefix).code, `${jobs} ${prefix}`).toBe(0)
    expect(s.called(), `${jobs} ${prefix}`).toContain(`CI_TITAN_PART=${told ? '1' : ''}\n`)
  })
  it("Lemnos's own run and a bridge shard are not told, whatever the environment had", () => {
    const s = setup()
    expect(s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_TITAN_PART: '1' }).code).toBe(0)
    expect(s.called()).toContain('CI_TITAN_PART=\n')
    expect(run(s, 'bridge-shard-1', 'ci-part').code).toBe(0)
    expect(s.called()).toContain('CI_TITAN_PART=\n')
  })
})

describe("ci-runner.sh run: Titan's browser-e2e part, and Lemnos's browser with it (phase C revised)", () => {
  const part = (s: { real: string }, prefix: string, extra: Record<string, string> = {}) => ({
    ...push(s.real),
    CI_PLAN_SHA: s.real,
    CI_RUN_JOBS: 'browser-e2e',
    CI_RUN_PREFIX: prefix,
    CI_ATTEMPT_URL: ATTEMPT,
    CI_STATUS_URL: `${ATTEMPT}browser-e2e`,
    CI_PART_E2E_WORKERS: '8',
    ...extra,
  })
  const lemnos = (s: { real: string }, extra: Record<string, string> = {}) => ({
    ...push(s.real),
    CI_PLAN_SHA: s.real,
    CI_ATTEMPT_URL: ATTEMPT,
    CI_STATUS_URL: `${ATTEMPT}lemnos`,
    ...extra,
  })

  it("the part runs with --jobs (so ci-local.sh plans no skips for it), under plan's prefix, with its workers", () => {
    const s = setup()
    for (const prefix of ['ci-part', 'report-ci']) {
      const r = s.run('run', part(s, prefix))
      expect(r.code, r.err).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --jobs browser-e2e\n`)
      expect(s.called()).toContain(`CI_STATUS_PREFIX=${prefix}\n`)
      expect(s.called()).toContain('CI_PART_E2E_WORKERS=8\n')
    }
    // the nightly too: always --jobs browser-e2e, never a plain run that ci-affected.sh could skip
    const ev = { ...push(s.real), GITHUB_EVENT_NAME: 'schedule' }
    expect(s.run('run', { ...part(s, 'ci-part'), ...ev }).code).toBe(0)
    expect(s.called(), ev.GITHUB_EVENT_NAME).toMatch(/ --jobs browser-e2e\n/)
    for (const bad of ['', 'local-ci', 'x']) expect(s.run('run', part(s, bad)).code, bad).toBe(1)
  })

  it("e2e: a part that starts after Lemnos's browser was answered in this attempt tests nothing; in shadow it still runs", () => {
    const s = setup()
    s.rows([
      `local-ci/browser\tsuccess\t${ATTEMPT}lemnos\tpassed on ci-runner (e2e packages here: browser-e2e did not answer)`,
    ])
    const r = s.run('run', part(s, 'ci-part'))
    expect(r.out).toContain('browser is already answered in this attempt')
    expect(s.called()).toBe('')
    expect(s.run('run', part(s, 'report-ci')).code).toBe(0)
    expect(s.called()).toContain('--jobs browser-e2e\n')
  })

  it("Lemnos's own run gets CI_BROWSER_E2E_PART, its wait and the shadow switch; no other run does", () => {
    const s = setup()
    const knobs = { CI_BROWSER_E2E_PART: 'browser-e2e', CI_BROWSER_E2E_WAIT: '300', CI_BROWSER_E2E_SHADOW: '1' }
    expect(s.run('run', lemnos(s, knobs)).code).toBe(0)
    expect(s.called()).toContain('CI_BROWSER_E2E_PART=browser-e2e\nCI_BROWSER_E2E_WAIT=300\nCI_BROWSER_E2E_SHADOW=1\n')
    expect(s.called()).toContain('CI_PART_E2E_WORKERS=\n')
    for (const env of [
      part(s, 'ci-part'),
      part(s, 'report-ci'),
      {
        ...push(s.real),
        CI_PLAN_SHA: s.real,
        CI_RUN_JOBS: 'image',
        CI_RUN_PREFIX: 'local-ci',
        CI_ATTEMPT_URL: ATTEMPT,
      },
      { ...push(s.real), CI_PLAN_SHA: s.real, CI_RUN_JOBS: 'vitest', CI_ATTEMPT_URL: ATTEMPT },
    ]) {
      expect(s.run('run', { ...env, ...knobs }).code, env.CI_RUN_JOBS).toBe(0)
      expect(s.called(), env.CI_RUN_JOBS).toContain(
        'CI_BROWSER_E2E_PART=\nCI_BROWSER_E2E_WAIT=\nCI_BROWSER_E2E_SHADOW=\n',
      )
    }
  })

  it('never CI_BROWSER_E2E_PART and CI_BROWSER_MAC_PART together: no run gets the browser-mac part any more', () => {
    const s = setup()
    const both = { CI_BROWSER_E2E_PART: 'browser-e2e', CI_BROWSER_E2E_WAIT: '300', CI_BROWSER_MAC_PART: 'browser-mac' }
    expect(s.run('run', lemnos(s, both)).code).toBe(0)
    expect(s.called()).toContain('CI_BROWSER_MAC_PART=\n')
    expect(s.called()).toContain('CI_BROWSER_E2E_PART=browser-e2e\n')
    expect(s.run('run', part(s, 'ci-part', both)).code).toBe(0)
    expect(s.called()).toContain('CI_BROWSER_MAC_PART=\n')
    expect(s.called()).toContain('CI_PUSH_BEFORE=\n')
  })
})

describe('ci-runner.sh plan: check on Titan (CI_TITAN_CHECK)', () => {
  const plan = (s: { real: string; run: ReturnType<typeof setup>['run'] }, env: Record<string, string>) => {
    const r = s.run('plan', { ...push(s.real), ...env })
    return { o: outputs(r.out), err: r.err, code: r.code }
  }
  it("off (unset or 'off'): today's plan exactly; a wait alone moves nothing", () => {
    const s = setup()
    const today = plan(s, {}).o
    expect(today).toMatchObject({ check_titan: '', check_wait: '' })
    for (const env of [
      { CI_TITAN_CHECK: 'off' },
      { CI_CHECK_WAIT: '300' },
      { CI_TITAN_CHECK: 'off', CI_CHECK_WAIT: '300' },
    ]) {
      const r = plan(s, env)
      expect(r.o).toEqual(today)
      expect(r.err).toBe('')
    }
  })

  it("shadow: Titan's check-titan posts report-ci/check; Lemnos runs its whole check, folds nothing", () => {
    const s = setup()
    for (const w of [undefined, '300']) {
      const r = plan(s, { CI_TITAN_CHECK: 'shadow', ...(w ? { CI_CHECK_WAIT: w } : {}) })
      expect(r.o).toMatchObject({
        check_titan: 'report-ci',
        check_wait: '',
        remote_jobs: '',
        fallback: '',
        remote_parts: '',
      })
      expect(r.err).toBe('')
    }
  })

  it('on with a positive wait: ci-part/check, folded by Lemnos with that wait; never in remote_jobs or the fallback', () => {
    const s = setup()
    for (const [w, n] of [
      ['300', '300'],
      ['090', '90'],
    ]) {
      const r = plan(s, { CI_TITAN_CHECK: 'on', CI_CHECK_WAIT: w as string })
      expect(r.o, w).toMatchObject({ check_titan: 'ci-part', check_wait: n, remote_jobs: '', fallback: '' })
      expect(r.err, w).toBe('')
    }
    // beside image on Titan: each keeps its own mode
    expect(plan(s, { CI_TITAN_CHECK: 'on', CI_CHECK_WAIT: '300', CI_TITAN_IMAGE: 'on' }).o).toMatchObject({
      titan: 'image',
      check_titan: 'ci-part',
      remote_jobs: 'image',
      fallback: 'titan:image',
    })
  })

  it('on: the newest check-shadow row with tests that run nowhere in `on` is a warning line, never a block', () => {
    const s = setup()
    const tsv = join(s.T, 'home/.cache/talos-ci/logs/check-shadow.tsv')
    mkdirSync(dirname(tsv), { recursive: true })
    const on = { CI_TITAN_CHECK: 'on', CI_CHECK_WAIT: '300' }
    const want = plan(s, on).o
    const write = (header: string, ...rows: string[]) => writeFileSync(tsv, `${[header, ...rows].join('\n')}\n`)
    const H = 'date\tsha\tdetail\truns_nowhere_in_on'
    write(H, 'd1\ts1\t/x/old.txt\t0', 'd2\ts2\t/x/new.txt\t3')
    const r = plan(s, on)
    expect(r.code).toBe(0)
    expect(r.o).toEqual(want)
    expect(r.err).toMatch(/::warning::plan: .*3 test\(s\) .*run nowhere.*\/x\/new\.txt/)
    // the newest row is what counts; shadow mode, an older file without the column, or no file: no line
    write(H, 'd1\ts1\t/x/old.txt\t3', 'd2\ts2\t/x/new.txt\t0')
    expect(plan(s, on).err).toBe('')
    write(H, 'd2\ts2\t/x/new.txt\t3')
    expect(plan(s, { CI_TITAN_CHECK: 'shadow' }).err).toBe('')
    write('date\tsha\tdetail', 'd2\ts2\t/x/new.txt')
    expect(plan(s, on).err).toBe('')
    write(H, 'd2\ts2\t/x/new.txt\t-')
    expect(plan(s, on).err).toBe('')
  })

  it('on without a positive CI_CHECK_WAIT is off, and one plain line says so', () => {
    const s = setup()
    const off = plan(s, {}).o
    const r = plan(s, { CI_TITAN_CHECK: 'on' })
    expect(r.o).toEqual(off)
    expect(r.err).toContain('CI_TITAN_CHECK=on but CI_CHECK_WAIT is not set; check runs on Lemnos\n')
    for (const w of ['0', 'x', '15m', '-5', '1234567']) {
      const b = plan(s, { CI_TITAN_CHECK: 'on', CI_CHECK_WAIT: w })
      expect(b.code, w).toBe(0)
      expect(b.o, w).toEqual(off)
      expect(b.err, w).toContain('check runs on Lemnos')
    }
  })

  it('an unknown value is off, and the log says so', () => {
    const s = setup()
    const off = plan(s, {}).o
    for (const v of ['ON', 'yes', 'e2e', 'on ', 'true']) {
      const r = plan(s, { CI_TITAN_CHECK: v, CI_CHECK_WAIT: '300' })
      expect(r.code, v).toBe(0)
      expect(r.o, v).toEqual(off)
      expect(r.err, v).toContain(`CI_TITAN_CHECK '${v}' is not off, shadow or on; taken as off`)
    }
  })

  it("on: Delphi's and Cyclops's gating parts are not folded (Titan has the whole check); a dispatch without check plans nothing", () => {
    const s = setup()
    for (const sw of [{ CI_DELPHI: 'on' }, { CI_DELPHI: 'shadow', CI_CYCLOPS: 'on' }]) {
      const o = plan(s, { CI_TITAN_CHECK: 'on', CI_CHECK_WAIT: '300', ...sw }).o
      expect(o, JSON.stringify(sw)).toMatchObject({
        check_titan: 'ci-part',
        remote_parts: '',
        delphi: '',
        cyclops: '',
        shard_tools: '',
      })
    }
    // shadow leaves them as they are
    expect(plan(s, { CI_TITAN_CHECK: 'shadow', CI_DELPHI: 'on' }).o.delphi).toBe('bridge-shard-1,vitest')
    const r = plan(s, { CI_TITAN_CHECK: 'on', CI_CHECK_WAIT: '300', CI_DELPHI: 'on' })
    expect(r.err).toContain('CI_TITAN_CHECK=on')
    const d = (jobs: string) =>
      outputs(
        s.run('plan', {
          GITHUB_EVENT_NAME: 'workflow_dispatch',
          INPUT_REF: 'main',
          INPUT_JOBS: jobs,
          CI_TITAN_CHECK: 'on',
          CI_CHECK_WAIT: '300',
        }).out,
      )
    expect(d('mod')).toMatchObject({ check_titan: '', check_wait: '' })
    expect(d('mod,check').check_titan).toBe('ci-part')
    expect(d('').check_titan).toBe('ci-part')
  })
})

describe("ci-runner.sh run: Titan's check-titan part, and Lemnos's check with it", () => {
  const part = (s: { real: string }, prefix: string, extra: Record<string, string> = {}) => ({
    ...push(s.real),
    CI_PLAN_SHA: s.real,
    CI_RUN_JOBS: 'check',
    CI_RUN_PREFIX: prefix,
    CI_ATTEMPT_URL: ATTEMPT,
    CI_STATUS_URL: `${ATTEMPT}check-titan`,
    ...extra,
  })
  it("the part runs --jobs check under plan's prefix; anything else is refused", () => {
    const s = setup()
    for (const prefix of ['ci-part', 'report-ci']) {
      const r = s.run('run', part(s, prefix))
      expect(r.code, r.err).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --jobs check\n`)
      expect(s.called()).toContain(`CI_STATUS_PREFIX=${prefix}\n`)
    }
    for (const bad of ['', 'local-ci', 'x']) expect(s.run('run', part(s, bad)).code, bad).toBe(1)
  })

  it("on: a part that starts after Lemnos's check was answered in this attempt tests nothing; in shadow it still runs", () => {
    const s = setup()
    s.rows([`local-ci/check\tsuccess\t${ATTEMPT}lemnos\tpassed on ci-runner (check here: check-titan did not answer)`])
    const r = s.run('run', part(s, 'ci-part'))
    expect(r.out).toContain('check is already answered in this attempt')
    expect(s.called()).toBe('')
    expect(s.run('run', part(s, 'report-ci')).code).toBe(0)
    expect(s.called()).toContain('--jobs check\n')
  })

  it("Lemnos's own run gets CI_CHECK_PART and CI_CHECK_WAIT; a part's run and the fallback do not", () => {
    const s = setup()
    const knobs = { CI_CHECK_PART: 'check-titan', CI_CHECK_WAIT: '300' }
    const lemnos = { ...push(s.real), CI_PLAN_SHA: s.real, CI_ATTEMPT_URL: ATTEMPT, CI_STATUS_URL: `${ATTEMPT}lemnos` }
    expect(s.run('run', { ...lemnos, ...knobs }).code).toBe(0)
    expect(s.called()).toContain('CI_CHECK_PART=check-titan\nCI_CHECK_WAIT=300\n')
    expect(s.run('run', { ...part(s, 'ci-part'), ...knobs }).code).toBe(0)
    expect(s.called()).toContain('CI_CHECK_PART=\nCI_CHECK_WAIT=\n')
    expect(
      s.run('fallback', { ...lemnos, ...knobs, CI_FALLBACK: 'titan:image', CI_RUN_STARTED: '2000-01-01T00:00:00Z' })
        .code,
    ).toBe(0)
    expect(s.called()).toContain('--jobs image\n')
    expect(s.called()).toContain('CI_CHECK_PART=\nCI_CHECK_WAIT=\n')
  })
})

describe('ci-runner.sh run on a part or report-only machine', () => {
  it('a part machine runs its parts under ci-part/, on the planned commit', () => {
    const s = setup()
    const r = s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_RUN_JOBS: 'bridge-shard-1,vitest' })
    expect(r.code, r.err).toBe(0)
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --jobs bridge-shard-1,vitest\n`)
    expect(s.called()).toContain('CI_STATUS_PREFIX=ci-part\n')
  })

  it('the Linux job posts under report-ci/', () => {
    const s = setup()
    s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_RUN_JOBS: 'linux' })
    expect(s.called()).toContain('CI_STATUS_PREFIX=report-ci\n')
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
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full\n`)
  })

  it("a planned commit that is not the event's own is refused (a wiring mistake would test nothing)", () => {
    const s = setup()
    const r = s.run('run', { ...push(s.real), CI_PLAN_SHA: 'b'.repeat(40) })
    expect(r.code).toBe(1)
    expect(r.err).toContain('is not the pushed commit')
    expect(s.called()).toBe('')
  })

  it('a part machine and fallback need the planned commit', () => {
    const s = setup()
    expect(s.run('run', { ...push(s.real), CI_RUN_JOBS: 'vitest' }).code).toBe(1)
    expect(s.run('fallback', { ...push(s.real), CI_FALLBACK: 'titan:image', CI_ATTEMPT_URL: ATTEMPT }).code).toBe(1)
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

describe('ci-runner.sh fallback: Lemnos takes a gating job another machine did not answer', () => {
  const env = (s: { real: string }, extra: Record<string, string> = {}) => ({
    ...push(s.real),
    CI_PLAN_SHA: s.real,
    CI_ATTEMPT_URL: ATTEMPT,
    CI_STATUS_URL: `${ATTEMPT}lemnos`,
    GITHUB_RUN_ID: '9',
    CI_FALLBACK: 'titan:image,mod',
    CI_FALLBACK_POLL: '1',
    ...extra,
  })

  it('nothing handed to another machine: nothing to take', () => {
    const s = setup()
    const r = s.run('fallback', env(s, { CI_FALLBACK: '' }))
    expect(r.code).toBe(0)
    expect(s.called()).toBe('')
  })

  it('every context it owes is final in this attempt: nothing taken, whatever its job says', () => {
    const s = setup()
    s.rows([
      `local-ci/image\tsuccess\t${ATTEMPT}titan\tpassed on titan`,
      `local-ci/mod\tfailure\t${ATTEMPT}titan\tfailed on titan`,
    ])
    s.jobs(['titan\tqueued'])
    expect(s.run('fallback', env(s)).code).toBe(0)
    expect(s.called()).toBe('')
  })

  it('its job never picked up: taken now, every unanswered context in one ci-local.sh call', () => {
    const s = setup()
    s.rows([`local-ci/image\tsuccess\t${ATTEMPT}titan\tpassed on titan`])
    s.jobs(['titan\tqueued'])
    expect(s.run('fallback', env(s)).code).toBe(0)
    expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --jobs mod\n`)
  })

  it('on a PR: refused, nothing taken (a PR never runs on a self-hosted machine)', () => {
    const s = setup()
    s.jobs(['titan\tcompleted'])
    const r = s.run(
      'fallback',
      env(s, {
        GITHUB_EVENT_NAME: 'pull_request',
        PR_NUMBER: '12',
        PR_HEAD_SHA: s.real,
        PR_HEAD_REPO: 'owner/talos-app',
        CI_FALLBACK: 'titan:image',
      }),
    )
    expect(r.code).toBe(1)
    expect(s.called()).toBe('')
  })

  // A Titan stopped (cancelled, timed out, its runner stopped) closes its pending as `error` on its way out: that is no answer, and
  // Lemnos takes the job over so a verdict still lands. A `failure` is an answer (a red). Lemnos's own `error` stands.
  it("another machine's error in this attempt is no answer: taken over; its failure is, and Lemnos's own error stands", () => {
    const cases: [string, string, boolean][] = [
      [
        'Titan stopped (error, its own link)',
        `local-ci/image\terror\t${ATTEMPT}titan\trun on titan ended before this job reported`,
        true,
      ],
      [
        'Titan cancelled (an error that says "not tested:")',
        `local-ci/image\terror\t${ATTEMPT}titan\tnot tested: run cancelled before this job reported (on titan); re-run`,
        true,
      ],
      ['Titan red (failure)', `local-ci/image\tfailure\t${ATTEMPT}titan\tfailed on titan`, false],
      [
        "Lemnos's own error",
        `local-ci/image\terror\t${ATTEMPT}lemnos\trun on ci-runner ended before this job reported`,
        false,
      ],
    ]
    for (const [name, row, taken] of cases) {
      const s = setup()
      s.rows([row])
      s.jobs(['titan\tcompleted'])
      expect(s.run('fallback', env(s, { CI_FALLBACK: 'titan:image' })).code, name).toBe(0)
      if (taken) expect(s.called(), name).toContain('--jobs image\n')
      else expect(s.called(), name).toBe('')
    }
  })

  it("the job it takes over is not left out again: the fallback's ci-local.sh gets no CI_REMOTE_JOBS", () => {
    const s = setup()
    s.jobs(['titan\tqueued'])
    s.run('fallback', env(s, { CI_FALLBACK: 'titan:image', CI_REMOTE_JOBS: 'image' }))
    expect(s.called()).toContain('--jobs image\n')
    expect(s.called()).toContain('CI_REMOTE_JOBS=\n')
  })

  it("the fallback's run never folds or splits mod: no CI_BROWSER_E2E_*, CI_BROWSER_MAC_PART or CI_PUSH_BEFORE", () => {
    const s = setup()
    s.jobs(['titan\tqueued'])
    s.run(
      'fallback',
      env(s, {
        CI_BROWSER_MAC_PART: 'mod-mac',
        CI_PUSH_BEFORE: 'b'.repeat(40),
        CI_BROWSER_E2E_PART: 'mod-e2e',
        CI_BROWSER_E2E_WAIT: '300',
        CI_BROWSER_E2E_SHADOW: '1',
      }),
    )
    expect(s.called()).toContain('--jobs image,mod\n')
    expect(s.called()).toContain('CI_BROWSER_MAC_PART=\n')
    expect(s.called()).toContain('CI_PUSH_BEFORE=\n')
    expect(s.called()).toContain('CI_BROWSER_E2E_PART=\nCI_BROWSER_E2E_WAIT=\nCI_BROWSER_E2E_SHADOW=\n')
  })

  it('its job completed without answering (it died, or refused): taken now', () => {
    const s = setup()
    s.jobs(['titan\tcompleted'])
    s.run('fallback', env(s))
    expect(s.called()).toContain('--jobs image,mod\n')
  })

  it('its job working past CI_REMOTE_DEADLINE: taken', () => {
    const s = setup()
    s.jobs(['titan\tin_progress'])
    s.run('fallback', env(s, { CI_REMOTE_DEADLINE: '0', CI_RUN_STARTED: '2000-01-01T00:00:00Z' }))
    expect(s.called()).toContain('--jobs image,mod\n')
  })

  // the job's status says why Lemnos answered it (ci-local.sh appends the note): its machine errored, never answered, or was
  // still working at the deadline
  it('each job it takes carries why, for its status text (CI_FALLBACK_NOTES)', () => {
    const cases: [string, string[], string, Record<string, string>, string][] = [
      ['never picked up', [], 'titan\tqueued', {}, 'image=titan did not answer;mod=titan did not answer'],
      [
        'its machine errored on one',
        [`local-ci/image\terror\t${ATTEMPT}titan\trun on titan ended before this job reported`],
        'titan\tcompleted',
        {},
        'image=titan errored;mod=titan did not answer',
      ],
      [
        'still working at the deadline',
        [],
        'titan\tin_progress',
        { CI_REMOTE_DEADLINE: '0', CI_RUN_STARTED: '2000-01-01T00:00:00Z' },
        'image=titan did not answer in time;mod=titan did not answer in time',
      ],
    ]
    for (const [name, rows, job, extra, notes] of cases) {
      const s = setup()
      s.rows(rows)
      s.jobs([job])
      expect(s.run('fallback', env(s, extra)).code, name).toBe(0)
      expect(s.called(), name).toContain(`CI_FALLBACK_NOTES=${notes}\n`)
    }
  })

  it("an earlier attempt's statuses are not this attempt's answer", () => {
    const s = setup()
    s.rows(['local-ci/image\tsuccess\thttps://example.test/r/runs/9/attempts/0#titan\tpassed'])
    s.jobs(['titan\tqueued'])
    s.run('fallback', env(s))
    expect(s.called()).toContain('--jobs image,mod\n')
  })

  it('a pending status of this attempt is no answer: the job is taken', () => {
    const s = setup()
    s.rows([`local-ci/image\tpending\t${ATTEMPT}titan\trunning`, `local-ci/mod\terror\t${ATTEMPT}titan\tcancelled`])
    s.jobs(['titan\tcompleted'])
    s.run('fallback', env(s))
    // and mod's error from Titan is no answer either (Titan was stopped): both are taken
    expect(s.called()).toContain('--jobs image,mod\n')
  })

  it('its job working, answered before the deadline: nothing taken (the loop waits, then reads again)', () => {
    const s = setup({
      gh: `case "$*" in
  *"/statuses?"*) n=$(cat "$HOME/n" 2>/dev/null || echo 0); echo $((n + 1)) > "$HOME/n"
    if [ "$n" -ge 2 ]; then printf 'local-ci/image\\tsuccess\\t${ATTEMPT}titan\\nlocal-ci/mod\\tsuccess\\t${ATTEMPT}titan\\n'; fi ;;
  *"/jobs"*) printf 'titan\\tin_progress\\n' ;;
esac
exit 0`,
    })
    const r = s.run(
      'fallback',
      env(s, { CI_REMOTE_DEADLINE: '600', CI_RUN_STARTED: new Date().toISOString().slice(0, 19) + 'Z' }),
    )
    expect(r.code, r.err).toBe(0)
    expect(s.called()).toBe('')
    expect(r.out).toContain('every job handed elsewhere is answered')
  })

  it('on the nightly and a dispatch a taken job runs --full, and the nightly keeps its long fuzz', () => {
    const s = setup()
    s.jobs(['titan\tqueued'])
    s.run('fallback', env(s, { GITHUB_EVENT_NAME: 'schedule', TALOS_CI_SCHEDULE_QUIET_HOURS: 'off' }))
    expect(s.called()).toContain(`--sha ${s.real} --full --jobs image,mod\n`)
    expect(s.called()).toContain('TALOS_FUZZ_MS=60000\n')
  })

  it('a bad CI_REMOTE_DEADLINE or CI_FALLBACK_POLL is refused before any read', () => {
    const s = setup()
    for (const bad of [{ CI_REMOTE_DEADLINE: 'HOME[$(id)]' }, { CI_FALLBACK_POLL: 'soon' }, { CI_FALLBACK_POLL: '0' }])
      expect(s.run('fallback', env(s, bad)).code, JSON.stringify(bad)).toBe(1)
  })

  describe('CI_DECLINE_JOBS: a job this machine never takes back', () => {
    // a gh that also writes down every status posted
    const ghPosting = `case "$*" in
  *"-X POST"*) echo "$*" >> "$HOME/../posts" ;;
  *"/statuses?"*) cat "$HOME/../rows" 2>/dev/null ;;
  *"/jobs"*) cat "$HOME/../jobs" 2>/dev/null ;;
esac
exit 0`
    const posts = (s: { T: string }) => (existsSync(join(s.T, 'posts')) ? readFileSync(join(s.T, 'posts'), 'utf8') : '')
    const dec = (s: { real: string }, extra: Record<string, string> = {}) =>
      env(s, { CI_FALLBACK: 'titan:image', CI_DECLINE_JOBS: 'image', ...extra })

    it('the owner answered: nothing run, nothing posted', () => {
      const s = setup({ gh: ghPosting })
      s.rows([`local-ci/image\tsuccess\t${ATTEMPT}titan\tpassed on titan`])
      s.jobs(['titan\tcompleted'])
      const r = s.run('fallback', dec(s))
      expect(r.code, r.err).toBe(0)
      expect(s.called()).toBe('')
      expect(posts(s)).toBe('')
    })

    it('no answer after the deadline: an error says why, and ci-local.sh is not run for it', () => {
      const s = setup({ gh: ghPosting })
      s.jobs(['titan\tin_progress'])
      const r = s.run('fallback', dec(s, { CI_REMOTE_DEADLINE: '0', CI_RUN_STARTED: '2000-01-01T00:00:00Z' }))
      expect(r.code, r.err).toBe(0)
      expect(s.called()).toBe('')
      expect(posts(s)).toContain('state=error')
      expect(posts(s)).toContain('context=local-ci/image')
      expect(posts(s)).toContain('not run: this machine declines image (CI_DECLINE_JOBS) and titan did not answer')
      expect(r.out).toContain('declined here')
    })

    it('the error post itself fails: ::error:: and a nonzero step, never a quiet green', () => {
      const s = setup({
        gh: `case "$*" in *"-X POST"*) echo "unexpected end of JSON input" >&2; exit 1 ;; *"/jobs"*) cat "$HOME/../jobs" 2>/dev/null ;; esac\nexit 0`,
      })
      s.jobs(['titan\tin_progress'])
      const r = s.run('fallback', dec(s, { CI_REMOTE_DEADLINE: '0', CI_RUN_STARTED: '2000-01-01T00:00:00Z' }))
      expect(r.code, r.err).toBe(1)
      expect(r.err).toContain('::error::ci-runner: fallback: could not post the error for local-ci/image')
    })

    it('its machine never picked it up: the same error at once', () => {
      const s = setup({ gh: ghPosting })
      s.jobs(['titan\tqueued'])
      expect(s.run('fallback', dec(s)).code).toBe(0)
      expect(s.called()).toBe('')
      expect(posts(s)).toContain('context=local-ci/image')
    })

    it(
      'still working on its machine before the deadline: nothing posted over it (the loop waits)',
      () => {
        const s = setup({
          gh: `case "$*" in
  *"-X POST"*) echo "$*" >> "$HOME/../posts" ;;
  *"/statuses?"*) n=$(cat "$HOME/n" 2>/dev/null || echo 0); echo $((n + 1)) > "$HOME/n"
    if [ "$n" -ge 2 ]; then printf 'local-ci/image\\tsuccess\\t${ATTEMPT}titan\\n'; fi ;;
  *"/jobs"*) printf 'titan\\tin_progress\\n' ;;
esac
exit 0`,
        })
        const started = new Date().toISOString().slice(0, 19) + 'Z'
        const r = s.run('fallback', dec(s, { CI_REMOTE_DEADLINE: '600', CI_RUN_STARTED: started }))
        expect(r.code, r.err).toBe(0)
        expect(s.called()).toBe('')
        expect(posts(s)).toBe('')
      },
      scaled(30_000),
    )

    it('only the declined job is held back: another unanswered job is still taken', () => {
      const s = setup({ gh: ghPosting })
      s.jobs(['titan\tcompleted'])
      expect(s.run('fallback', dec(s, { CI_FALLBACK: 'titan:image,mod' })).code).toBe(0)
      expect(s.called()).toContain('--jobs mod\n')
      expect(posts(s)).toContain('context=local-ci/image')
      expect(posts(s)).not.toContain('context=local-ci/mod')
    })

    it('a job not declined: taken as today, nothing posted', () => {
      const s = setup({ gh: ghPosting })
      s.jobs(['titan\tcompleted'])
      expect(s.run('fallback', dec(s, { CI_DECLINE_JOBS: 'mobile' })).code).toBe(0)
      expect(s.called()).toContain('--jobs image\n')
      expect(posts(s)).toBe('')
    })

    it('a malformed or unknown CI_DECLINE_JOBS is refused before any read', () => {
      const s = setup({ gh: ghPosting })
      for (const bad of ['image,', ',image', 'image,,mod', 'image;x', 'nope', 'IMAGE', 'image mod'])
        expect(s.run('fallback', dec(s, { CI_DECLINE_JOBS: bad })).code, bad).toBe(1)
      expect(s.called()).toBe('')
      expect(posts(s)).toBe('')
    })
  })

  it('a malformed CI_FALLBACK is refused', () => {
    const s = setup()
    for (const bad of ['titan', 'titan:check;x', ':image', 'titan:image,'])
      expect(s.run('fallback', env(s, { CI_FALLBACK: bad })).code, bad).toBe(1)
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
  const titan = { CI_TITAN_CHECK: 'on', CI_CHECK_WAIT: '1800', CI_TITAN_BROWSER: 'e2e', CI_BROWSER_E2E_WAIT: '1800' }
  const all = [
    'online\tself-hosted,macOS,ARM64,talos-ci',
    'online\tself-hosted,Linux,X64,talos-ci-report',
    'online\tself-hosted,Linux,X64,talos-ci-linux',
    'online\tself-hosted,Linux,X64,talos-ci-linux-b',
  ]
  it('Titan online: check and the e2e packages go to it, as before', () => {
    const s = setup()
    s.runners(all)
    const r = s.run('plan', { ...push(s.real), ...titan })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({
      check_titan: 'ci-part',
      check_wait: '1800',
      browser_e2e: '', // browser is whole on Titan now, so there is no e2e part to hand over
      e2e_wait: '',
    })
    expect(r.err).not.toContain('is online')
  })

  it('Titan offline: no part goes to it, and the plan says why', () => {
    const s = setup()
    s.runners(
      all.map((l) =>
        l.includes('talos-ci-linux,') || l.endsWith('talos-ci-linux') ? l.replace('online', 'offline') : l,
      ),
    )
    const r = s.run('plan', { ...push(s.real), ...titan })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ check_titan: '', check_wait: '', browser_e2e: '', e2e_wait: '' })
    expect(r.err).toContain(
      'plan: CI_TITAN_CHECK=on, but no runner labelled talos-ci-linux is online (its runner is offline)',
    )
    expect(r.err).toContain('plan: CI_TITAN_BROWSER=e2e, but no runner labelled talos-ci-linux is online')
  })

  it('Titan offline: image (on) is not handed over either: no remote job, no fallback', () => {
    const s = setup()
    s.runners(all.filter((l) => !l.endsWith('talos-ci-linux')))
    const r = s.run('plan', { ...push(s.real), CI_TITAN_IMAGE: 'on' })
    expect(outputs(r.out)).toMatchObject({ titan: '', remote_jobs: '', fallback: '' })
    expect(r.err).toContain('no runner labelled talos-ci-linux is online (no runner of this repository has that label)')
  })

  it('the runners cannot be read (a 403): nothing goes to another machine, and the line says it could not be read', () => {
    const s = setup()
    s.runnersFail()
    const r = s.run('plan', { ...push(s.real), ...titan, CI_DELPHI: 'on', CI_HESTIA: 'on' })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ check_titan: '', browser_e2e: '', delphi: '', hestia: '', remote_parts: '' })
    expect(r.err).toContain('the runners list could not be read (gh api exit 1)')
  })

  it("no token at all: this Mac's login of the repository owner is read by name; none: nothing goes", () => {
    const s = setup()
    s.runners(all)
    const r = s.run('plan', { ...push(s.real), ...titan, GH_TOKEN: '', GH_FAKE_LOGIN_TOKEN: 'owner-token' })
    expect(outputs(r.out)).toMatchObject({ check_titan: 'ci-part' })
    expect(s.runnerCalls()).toContain('GH_TOKEN=owner-token')
    const n = setup()
    n.runners(all)
    const r2 = n.run('plan', { ...push(n.real), ...titan, GH_TOKEN: '', GH_FAKE_LOGIN_TOKEN: '' })
    expect(outputs(r2.out)).toMatchObject({ check_titan: '', browser_e2e: '' })
    expect(r2.err).toContain('no token')
  })

  it('a machine with no runner in the repository (Delphi, Cyclops) is not handed a shard; one that is online still is', () => {
    const s = setup()
    s.runners(all.concat('online\tself-hosted,macOS,ARM64,talos-ci-cyclops'))
    const r = s.run('plan', { ...push(s.real), CI_DELPHI: 'on', CI_CYCLOPS: 'on' })
    const o = outputs(r.out)
    expect(o.delphi).toBe('')
    expect(o.cyclops).toBe('bridge-shard-2')
    expect(o.remote_parts).toBe('bridge-shard-2:cyclops')
    expect(r.err).toContain('CI_DELPHI=on, but no runner labelled talos-ci-delphi is online')
  })

  it("the hostile nightly's report-only copies need Titan's second runner (talos-ci-linux-b)", () => {
    const s = setup()
    s.runners(all.filter((l) => !l.endsWith('talos-ci-linux-b')))
    const r = s.run('plan', { ...push(s.real), ...titan, CI_HOSTILE: '1', CI_TITAN_HOSTILE: 'shadow' })
    expect(outputs(r.out)).toMatchObject({ check_titan: '', browser_e2e: '', linux_label: '' })
    expect(r.err).toContain('no runner labelled talos-ci-linux-b is online')
    const ok = setup()
    ok.runners(all)
    const r2 = ok.run('plan', { ...push(ok.real), ...titan, CI_HOSTILE: '1', CI_TITAN_HOSTILE: 'shadow' })
    expect(outputs(r2.out)).toMatchObject({
      check_titan: 'report-ci',
      browser_e2e: 'report-ci',
      linux_label: 'talos-ci-linux-b',
    })
  })

  it("every switch off: the runners are not asked at all (browser, which is Titan's, is the one thing that asks, so a run without it does not)", () => {
    const s = setup()
    const r = s.run('plan', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main', INPUT_JOBS: 'mod' })
    expect(r.code, r.err).toBe(0)
    expect(s.runnerCalls()).toBe('')
  })

  it('CI_RUNNERS_TOKEN wins over GH_TOKEN; with neither, the owner is asked for by name (gh auth token --user owner)', () => {
    const s = setup()
    s.runners(all)
    s.run('plan', { ...push(s.real), ...titan, CI_RUNNERS_TOKEN: 'runners-token', GH_TOKEN: 'job-token' })
    expect(s.runnerCalls()).toContain('GH_TOKEN=runners-token')
    expect(s.authCalls()).toBe('')
    const n = setup()
    n.runners(all)
    n.run('plan', { ...push(n.real), ...titan, GH_TOKEN: '', GH_FAKE_LOGIN_TOKEN: 'owner-token' })
    expect(n.authCalls()).toContain('auth token --hostname github.com --user owner')
  })

  it('an answer that is not had within the limit is an unreadable list: nothing goes, an annotation says so', () => {
    const s = setup()
    s.runners(all)
    s.runnersSlow()
    const r = s.run('plan', { ...push(s.real), ...titan, CI_ONLINE_TIMEOUT_S: '1' })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ check_titan: '', browser_e2e: '' })
    expect(r.err).toContain(
      '::warning::plan: CI_TITAN_CHECK=on, but no runner labelled talos-ci-linux is online (the runners list could not be read (gh api exit 142))',
    )
  })

  it('two runners with one label, one offline: the label is online; labels match without regard to case', () => {
    const s = setup()
    s.runners(['offline\tself-hosted,Linux,X64,talos-ci-linux', 'online\tself-hosted,Linux,X64,Talos-CI-Linux'])
    const r = s.run('plan', { ...push(s.real), ...titan })
    expect(outputs(r.out)).toMatchObject({ check_titan: 'ci-part', browser_e2e: '' })
  })

  it('a dispatch that lists only some jobs: the runners are still asked, and a part its list leaves out is not planned either way', () => {
    const s = setup()
    s.runners(all)
    const r = s.run('plan', {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      INPUT_REF: 'main',
      INPUT_JOBS: 'mod',
      ...titan,
    })
    expect(r.code, r.err).toBe(0)
    expect(outputs(r.out)).toMatchObject({ check_titan: '', browser_e2e: '' })
  })

  it('the hostile nightly with CI_TITAN_HOSTILE off hands nothing anywhere and asks nothing', () => {
    const s = setup()
    const r = s.run('plan', { ...push(s.real), ...titan, CI_HOSTILE: '1' })
    expect(outputs(r.out)).toMatchObject({ check_titan: '', browser_e2e: '', linux_label: '' })
    expect(s.runnerCalls()).toBe('')
  })
})

describe('main CI browser job: it runs on Titan only (CI_BROWSER_HOST), never on the Mac', () => {
  const plan = (s: ReturnType<typeof setup> & { real: string }, env: Record<string, string> = {}) => {
    const r = s.run('plan', { ...push(s.real), ...env })
    return { o: outputsAll(r.out), err: r.err, code: r.code, out: r.out }
  }
  const browserPlan = {
    browser_titan: 'local-ci',
    remote_jobs: 'browser',
    browser_remote: 'browser-titan',
    fallback: '',
    browser_e2e: '',
    e2e_wait: '',
  }

  it('the host defaults to titan: unset, empty and titan plan the same; browser is Titan job, left out on Lemnos, never a part', () => {
    const s = setup()
    const base = plan(s)
    expect(base.code, base.err).toBe(0)
    expect(base.o).toMatchObject(browserPlan)
    for (const v of ['', 'titan']) expect(plan(s, { CI_BROWSER_HOST: v }).o).toEqual(base.o)
    // the e2e part and its wait have nothing to fold into any more; image still goes its own way beside it
    expect(plan(s, { CI_TITAN_BROWSER: 'e2e', CI_BROWSER_E2E_WAIT: '300' }).o).toMatchObject(browserPlan)
    expect(plan(s, { CI_TITAN_IMAGE: 'on' }).o).toMatchObject({
      titan: 'image',
      remote_jobs: 'image,browser',
      fallback: 'titan:image',
      browser_titan: 'local-ci',
    })
  })

  it('any other host is refused loudly, and the plan prints nothing to run: never "the Mac, then"', () => {
    const s = setup()
    for (const v of ['mac', 'm5-max', 'lemnos', 'TITAN', ' titan', 'titan,mac', 'macos']) {
      const r = plan(s, { CI_BROWSER_HOST: v })
      expect(r.code, v).toBe(1)
      expect(r.err, v).toContain(`CI_BROWSER_HOST '${v}' is not one of: titan`)
      expect(r.out, v).toBe('')
    }
  })

  it('a dispatch for other jobs, and the hostile nightly, do not hand browser to Titan', () => {
    const s = setup()
    const d = { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main', INPUT_JOBS: 'check' }
    expect(plan(s, d).o).toMatchObject({ browser_titan: '', browser_remote: '', remote_jobs: '', fallback: '' })
    expect(plan(s, { ...d, INPUT_JOBS: 'check,browser' }).o).toMatchObject(browserPlan)
    expect(plan(s, { CI_HOSTILE: '1' }).o).toMatchObject({ browser_titan: '', browser_remote: '', remote_jobs: '' })
  })

  it('Lemnos run: an unknown host is refused before anything runs', () => {
    const s = setup()
    const r = s.run('run', { ...push(s.real), CI_BROWSER_HOST: 'mac' })
    expect(r.code).toBe(1)
    expect(r.err).toContain("CI_BROWSER_HOST 'mac' is not one of: titan")
    expect(s.called()).toBe('')
    // with image already left out by plan: browser joins it
    const planned = s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real, CI_REMOTE_JOBS: 'image' })
    expect(planned.code, planned.err).toBe(0)
    expect(s.called()).toContain('CI_REMOTE_JOBS=image,browser\n')
  })

  it('Lemnos run with no plan: CI_REMOTE_JOBS carries browser to ci-local.sh', () => {
    const s = setup()
    const r = s.run('run', { ...push(s.real), CI_PLAN_SHA: s.real })
    expect(r.code, r.err).toBe(0)
    expect(s.called()).toContain('CI_REMOTE_JOBS=browser\n')
  })

  it('the hostile nightly drops browser from Lemnos too (the M5 never runs browser)', () => {
    const s = setup()
    s.run('run', { ...push(s.real), CI_HOSTILE: '1' })
    expect(s.called()).toContain('CI_REMOTE_JOBS=browser\n')
  })

  it("Titan offline: no browser-titan job is planned (it would queue and hold the group), browser stays Titan's, and no Mac run", () => {
    const s = setup()
    s.runners([
      'online\tself-hosted,macOS,ARM64,talos-ci',
      'offline\tself-hosted,Linux,X64,talos-ci-linux',
      'online\tself-hosted,Linux,X64,talos-ci-linux-b',
    ])
    const r = plan(s)
    expect(r.code, r.err).toBe(0)
    expect(r.o).toMatchObject({
      browser_titan: '',
      browser_remote: 'browser-titan',
      remote_jobs: 'browser',
      fallback: '',
    })
    expect(r.err).toContain('browser-titan is not started')
    // an unreadable runner list reads as offline too
    const u = setup()
    u.runnersFail()
    expect(plan(u).o).toMatchObject({ browser_titan: '', browser_remote: 'browser-titan' })
  })

  it("Titan's browser job: local-ci/ prefix only, the Linux switch on, and not a gating part (a red there is main's red)", () => {
    const s = setup()
    const env = { ...push(s.real), CI_PLAN_SHA: s.real, CI_RUN_JOBS: 'browser', CI_RUN_PREFIX: 'local-ci' }
    const r = s.run('run', env)
    expect(r.code, r.err).toBe(0)
    const c = s.called()
    expect(c).toContain(`args: --ref ${s.real} --sha ${s.real} --jobs browser\n`)
    expect(c).toContain('CI_STATUS_PREFIX=local-ci\n')
    expect(c).toContain('CI_BROWSER_LINUX=1\n')
    expect(c).toContain('CI_TITAN_PART=\n') // the Mac never "re-runs it": a Titan red is not converted
    for (const prefix of ['report-ci', 'ci-part', '']) {
      const bad = setup().run('run', { ...env, CI_RUN_PREFIX: prefix })
      expect(bad.code, prefix).toBe(1)
      expect(bad.err, prefix).toContain('is not local-ci')
    }
  })

  describe('browser-wait: browser is never taken by the Mac, and its error says RUNNER', () => {
    const bw = (s: { real: string }, extra: Record<string, string> = {}) => ({
      ...push(s.real),
      CI_PLAN_SHA: s.real,
      CI_ATTEMPT_URL: ATTEMPT,
      CI_STATUS_URL: `${ATTEMPT}lemnos`,
      GITHUB_RUN_ID: '9',
      CI_RUN_STARTED: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      CI_BROWSER_JOB: 'browser-titan',
      CI_FALLBACK_POLL: '1',
      ...extra,
    })
    const LATE = { CI_RUN_STARTED: new Date(Date.now() - 3600_000).toISOString().replace(/\.\d+Z$/, 'Z') } // the run began an hour ago: past CI_BROWSER_START_WAIT (30 min), inside the working job's deadline
    it('no browser-titan job at all (Titan offline): an error "titan offline" at once, and no ci-local.sh call', () => {
      const s = setup()
      s.jobs(['delphi\tcompleted'])
      const r = s.run('browser-wait', bw(s))
      expect(r.code, r.err).toBe(0)
      expect(s.called()).toBe('')
      expect(s.ghPosts()).toContain('state=error')
      expect(s.ghPosts()).toContain('context=local-ci/browser')
      expect(s.ghPosts()).toContain('not tested: RUNNER: titan offline')
    })
    it('issue 437: a job plan DID start, absent from the job list, is not "titan offline": it is waited for, then said as what it is', () => {
      const s = setup()
      s.jobs(['delphi\tcompleted'])
      const r = s.run('browser-wait', bw(s, { CI_BROWSER_PLANNED: 'local-ci', ...LATE, CI_BROWSER_LIST_WAIT: '0' }))
      expect(r.code, r.err).toBe(0)
      expect(s.ghPosts()).toContain("not tested: RUNNER: browser-titan was planned but is not in the run's job list")
      expect(s.ghPosts()).not.toContain('titan offline')
    })
    it('issue 437: an unreadable job list never reads as "titan offline" either', () => {
      const s = setup()
      s.jobsFail()
      const r = s.run('browser-wait', bw(s, { CI_BROWSER_PLANNED: 'local-ci', ...LATE, CI_BROWSER_LIST_WAIT: '0' }))
      expect(r.code, r.err).toBe(0)
      expect(s.ghPosts()).toContain("not tested: RUNNER: the run's jobs could not be read")
      expect(s.ghPosts()).not.toContain('titan offline')
      // and with nothing planned (plan found Titan offline) an unreadable list is still no proof of anything: no "offline" claim
      const t = setup()
      t.jobsFail()
      expect(t.run('browser-wait', bw(t, { ...LATE, CI_BROWSER_LIST_WAIT: '0' })).code).toBe(0)
      expect(t.ghPosts()).not.toContain('titan offline')
    })
    it('issue 437: a planned job that shows up late (the list lagged) and answers is never called offline: nothing posted', async () => {
      const s = setup()
      s.jobs(['delphi\tcompleted'])
      const child = spawn('bash', [join(s.clone, 'scripts/ci-runner.sh'), 'browser-wait'], {
        cwd: s.clone,
        env: {
          PATH: `${join(s.T, 'bin')}:${process.env.PATH}`,
          HOME: join(s.T, 'home'),
          TMPDIR: s.T,
          GH_TOKEN: 't',
          GITHUB_REPOSITORY: 'owner/talos-app',
          ...bw(s, { CI_BROWSER_PLANNED: 'local-ci', ...LATE }),
        },
      })
      const done = new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
      await new Promise((r) => setTimeout(r, scaled(2500)))
      expect(child.exitCode).toBeNull() // waiting, not posting "offline" at once
      expect(s.ghPosts()).toBe('')
      s.jobs(['browser-titan\tin_progress'])
      s.rows([`local-ci/browser\tsuccess\t${ATTEMPT}browser-titan\tpassed on titan in 900s`])
      expect(await done).toBe(0)
      expect(s.ghPosts()).toBe('')
    })
    // The step runs after ci's run step, so in production the run began an hour ago: past CI_BROWSER_START_WAIT (30 min), inside the working job's deadline: the grace for a list that lags or fails is counted
    // from the step's own start (R1-1, R1-5), never from the run's. LATE is such a run.
    it('issue 437 R1-1: one failed read of the job list, then a good one, posts nothing (a run that began an hour ago, past the 30-minute start wait)', async () => {
      const s = setup()
      s.jobs(['browser-titan\tin_progress'])
      s.jobsFailOnce()
      const child = spawn('bash', [join(s.clone, 'scripts/ci-runner.sh'), 'browser-wait'], {
        cwd: s.clone,
        env: {
          PATH: `${join(s.T, 'bin')}:${process.env.PATH}`,
          HOME: join(s.T, 'home'),
          TMPDIR: s.T,
          GH_TOKEN: 't',
          GITHUB_REPOSITORY: 'owner/talos-app',
          ...bw(s, { CI_BROWSER_PLANNED: 'local-ci', ...LATE }),
        },
      })
      const done = new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
      await new Promise((r) => setTimeout(r, scaled(2500)))
      expect(child.exitCode).toBeNull() // the read failed once, the next one saw the job working: still waiting
      expect(s.ghPosts()).toBe('')
      s.rows([`local-ci/browser\tsuccess\t${ATTEMPT}browser-titan\tpassed on titan in 900s`])
      expect(await done).toBe(0)
      expect(s.ghPosts()).toBe('')
    })
    it('issue 437 R1-1: the list grace is counted from the step, so a job still missing after it is said as what it is', () => {
      const s = setup()
      s.jobs(['delphi\tcompleted'])
      const r = s.run(
        'browser-wait',
        bw(s, { CI_BROWSER_PLANNED: 'local-ci', ...LATE, CI_BROWSER_LIST_WAIT: '2', CI_FALLBACK_POLL: '1' }),
      )
      expect(r.code, r.err).toBe(0)
      expect(s.ghPosts()).toContain("browser-titan was planned but is not in the run's job list after 2s")
      expect(s.ghPosts()).not.toContain('titan offline')
    })
    it('the job ended with no answer: an error that says so', () => {
      const s = setup()
      s.jobs(['browser-titan\tcompleted'])
      expect(s.run('browser-wait', bw(s)).code).toBe(0)
      expect(s.ghPosts()).toContain('not tested: RUNNER: browser-titan ended with no answer')
      expect(s.ghPosts()).not.toContain('/cancel') // finished: nothing to release
      expect(s.called()).toBe('')
    })
    it("Titan's own RUNNER error of this attempt is not overwritten by the generic one", () => {
      const s = setup()
      s.rows([`local-ci/browser\terror\t${ATTEMPT}browser-titan\tnot tested: RUNNER: the browser crashed on titan`])
      s.jobs(['browser-titan\tcompleted'])
      expect(s.run('browser-wait', bw(s)).code).toBe(0)
      expect(s.ghPosts()).toBe('')
    })
    it("issue 437 R2-3: Titan's run-limit status (not tested: the browser run was stopped at its limit) is a final answer too, on local-ci/browser and on nightly-ci/browser", () => {
      const limit = 'not tested: the browser run was stopped at its limit of 80 min on titan'
      for (const [ctx, env] of [
        ['local-ci/browser', {}],
        ['nightly-ci/browser', { CI_NIGHTLY: '1' }],
      ] as const) {
        const s = setup()
        s.rows([`${ctx}\terror\t${ATTEMPT}browser-titan\t${limit}`])
        s.jobs(['browser-titan\tcompleted'])
        expect(s.run('browser-wait', bw(s, env)).code, ctx).toBe(0)
        expect(s.ghPosts(), ctx).toBe('') // nothing is posted over the real reason
      }
    })
    it('queued past its start wait: an error (close then cancels the job); in_progress past its deadline likewise', () => {
      for (const [st, env, text] of [
        ['queued', { CI_BROWSER_START_WAIT: '0' }, 'titan did not start browser-titan in 0s (queued)'],
        ['in_progress', { CI_BROWSER_DEADLINE: '0' }, 'browser-titan did not finish in 0s'],
      ] as const) {
        const s = setup()
        s.jobs([`browser-titan\t${st}`])
        expect(s.run('browser-wait', bw(s, { ...env, CI_RUN_STARTED: '2000-01-01T00:00:00Z' })).code, st).toBe(0)
        expect(s.ghPosts(), st).toContain(`not tested: RUNNER: ${text}`)
        // only a job that never started is cancelled (with this run, after the error is posted); a working one never is
        const cancelled = s.ghPosts().includes('actions/runs/9/cancel')
        expect(cancelled, st).toBe(st === 'queued')
        if (cancelled) expect(s.ghPosts().indexOf('state=error')).toBeLessThan(s.ghPosts().indexOf('/cancel'))
      }
    })
    it('answered in this attempt (green or red): nothing posted', () => {
      const s = setup()
      s.rows([`local-ci/browser\tfailure\t${ATTEMPT}browser-titan\tfailed on titan`])
      s.jobs(['browser-titan\tcompleted'])
      expect(s.run('browser-wait', bw(s)).code).toBe(0)
      expect(s.ghPosts()).toBe('')
    })
    it('a queued job within its start wait is waited for (image is not held: it is not in this step), then an answer ends the wait', async () => {
      const s = setup()
      s.jobs(['browser-titan\tqueued'])
      const child = spawn('bash', [join(s.clone, 'scripts/ci-runner.sh'), 'browser-wait'], {
        cwd: s.clone,
        env: {
          PATH: `${join(s.T, 'bin')}:${process.env.PATH}`,
          HOME: join(s.T, 'home'),
          TMPDIR: s.T,
          GH_TOKEN: 't',
          GITHUB_REPOSITORY: 'owner/talos-app',
          ...bw(s),
        },
      })
      const done = new Promise<number | null>((r) => child.on('exit', (c) => r(c)))
      await new Promise((r) => setTimeout(r, scaled(2500)))
      expect(child.exitCode).toBeNull() // still waiting
      s.rows([`local-ci/browser\tsuccess\t${ATTEMPT}browser-titan\tpassed on titan in 900s`])
      expect(await done).toBe(0)
      expect(s.ghPosts()).toBe('')
    })
  })

  describe('ci-runner.sh redispatch: a RUNNER fault is asked for again, a failure never', () => {
    const own = `${ATTEMPT}browser-titan`
    const rd = (s: { real: string }, extra: Record<string, string> = {}) => ({
      ...push(s.real),
      CI_PLAN_SHA: s.real,
      CI_STATUS_URL: own,
      ...extra,
    })
    const runner = (url = own) => `local-ci/browser\terror\t${url}\tnot tested: RUNNER: the browser crashed on titan`
    it('the first RUNNER fault: one dispatch of this workflow, this commit, only browser', () => {
      const s = setup()
      s.rows([runner()])
      const r = s.run('redispatch', rd(s))
      expect(r.code, r.err).toBe(0)
      expect(s.workflowCalls()).toBe(
        `workflow run ci-runner.yml --repo owner/talos-app --ref main -f ref=${s.real} -f jobs=browser\n`,
      )
    })
    it('the dispatch names the push run it stands in for (redispatch_of); a re-dispatch of a re-dispatch keeps it; a hand dispatch has none', () => {
      const s = setup()
      s.rows([runner()])
      expect(s.run('redispatch', rd(s, { GITHUB_RUN_ID: '4242' })).code).toBe(0)
      expect(s.workflowCalls()).toBe(
        `workflow run ci-runner.yml --repo owner/talos-app --ref main -f ref=${s.real} -f jobs=browser -f redispatch_of=4242\n`,
      )
      const t = setup()
      t.rows([runner()])
      const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '9000' }
      expect(t.run('redispatch', rd(t, { ...dispatch, CI_REDISPATCH_OF: '4242' })).code).toBe(0)
      expect(t.workflowCalls()).toContain('-f redispatch_of=4242') // the push run, not this dispatch's own id
      expect(t.workflowCalls()).not.toContain('9000')
      const h = setup()
      h.rows([runner()])
      expect(h.run('redispatch', rd(h, dispatch)).code).toBe(0)
      expect(h.workflowCalls()).not.toContain('redispatch_of')
      const o = setup() // a push run of an older commit than the one re-dispatched, or a non-numeric marker: none
      o.rows([runner()])
      expect(o.run('redispatch', rd(o, { GITHUB_RUN_ID: '4242', GITHUB_SHA: 'f'.repeat(40) })).code).toBe(0)
      expect(o.workflowCalls()).not.toContain('redispatch_of')
    })
    it('a second RUNNER fault is asked for again (the second re-dispatch)', () => {
      const s = setup()
      const two = `${ATTEMPT.replace('attempts/1', 'attempts/2')}browser-titan`
      s.rows([runner(two), runner('https://example.test/r/runs/8/attempts/1#browser-titan')])
      const r = s.run('redispatch', rd(s, { CI_STATUS_URL: two }))
      expect(r.code, r.err).toBe(0)
      expect(s.workflowCalls()).toContain('-f jobs=browser')
    })
    it('a schedule (the nightly) and the hostile run are never re-dispatched, even with a RUNNER error in their own context', () => {
      for (const [extra, ctx] of [
        [
          { GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', TALOS_CI_SCHEDULE_QUIET_HOURS: 'off' },
          'nightly-ci/browser',
        ],
        [{ CI_HOSTILE: '1' }, 'hostile-ci/browser'],
        [{ GITHUB_EVENT_NAME: 'pull_request' }, 'local-ci/browser'],
      ] as const) {
        const s = setup()
        s.rows([runner().replace('local-ci/browser', ctx)])
        const r = s.run('redispatch', { ...rd(s), ...extra })
        expect(r.code, r.err).toBe(0)
        expect(s.workflowCalls(), ctx).toBe('')
      }
    })
    it('the third RUNNER fault of this commit: not again, a loud ::error::, still an error status', () => {
      const s = setup()
      s.rows([
        runner(`${ATTEMPT.replace('attempts/1', 'attempts/2')}browser-titan`),
        runner('https://example.test/r/runs/7/attempts/1#browser-titan'),
        runner('https://example.test/r/runs/8/attempts/1#browser-titan'),
      ])
      const r = s.run(
        'redispatch',
        rd(s, { CI_STATUS_URL: `${ATTEMPT.replace('attempts/1', 'attempts/2')}browser-titan` }),
      )
      expect(r.code, r.err).toBe(0)
      expect(s.workflowCalls()).toBe('')
      expect(r.out).toContain('::error::ci-runner: browser hit a RUNNER fault 3 times')
    })
    it('a failure, a pass, or an error that is no RUNNER fault: never re-dispatched', () => {
      for (const row of [
        `local-ci/browser\tfailure\t${own}\tfailed on titan`,
        `local-ci/browser\tsuccess\t${own}\tpassed on titan in 900s`,
        `local-ci/browser\terror\t${own}\tnot tested: setup failed`,
        runner('https://example.test/r/runs/9/attempts/1#lemnos'), // another job's RUNNER error
      ]) {
        const s = setup()
        s.rows([row])
        expect(s.run('redispatch', rd(s)).code, row).toBe(0)
        expect(s.workflowCalls(), row).toBe('')
      }
    })
    it('the dispatch itself fails: the step fails loudly', () => {
      const s = setup()
      s.rows([runner()])
      s.workflowFails()
      const r = s.run('redispatch', rd(s))
      expect(r.code).toBe(1)
      expect(r.err).toContain('could not re-dispatch browser')
    })
    it('unreadable statuses: not re-dispatched blindly, the step fails', () => {
      const s = setup({ gh: 'exit 1' })
      const r = s.run('redispatch', rd(s))
      expect(r.code).toBe(1)
      expect(s.workflowCalls()).toBe('')
    })
  })
})

// Quick checks per push and the nightly's lanes (docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)"): both are armed only by the
// repository variables CI_PUSH_MODE=quick and CI_NIGHTLY_LANES=on. Unset, the plan and the run are the ones every describe above pins.
describe('quick pushes and the nightly lanes (CI_PUSH_MODE, CI_NIGHTLY_LANES)', () => {
  const nightly = (s: { real: string }) => ({ ...push(s.real), GITHUB_EVENT_NAME: 'schedule' })
  const everySwitchOn = {
    CI_DELPHI: 'on',
    CI_CYCLOPS: 'on',
    CI_HESTIA: 'on',
    CI_TITAN_IMAGE: 'on',
    CI_TITAN_BROWSER: 'e2e-shadow',
    CI_TITAN_CHECK: 'shadow',
  }
  // today's plan, as the script at the base of this change prints it (every key, in order), with the switches above all off
  const today = (sha: string, browser = true) =>
    [
      `sha=${sha}`,
      'remote_parts=',
      'delphi=',
      'cyclops=',
      'hestia=',
      'titan=',
      'titan_prefix=',
      `remote_jobs=${browser ? 'browser' : ''}`,
      'fallback=',
      'browser_e2e=',
      'e2e_wait=',
      'shard_tools=',
      'check_titan=',
      'check_wait=',
      'linux_label=',
      `browser_titan=${browser ? 'local-ci' : ''}`,
      `browser_remote=${browser ? 'browser-titan' : ''}`,
      '',
    ].join('\n')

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
    // with a switch on, the same: the new keys never appear unless the nightly's lanes are armed
    const on = s.run('plan', { ...push(s.real), CI_DELPHI: 'on' })
    expect(on.out).not.toContain('linux_titan')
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
    expect(r.out).toBe(today(s.real, false))
    // the same switches without it do send work away (the control: the test could not pass on a plan that sends nothing anyway)
    expect(outputsAll(s.run('plan', { ...push(s.real), ...everySwitchOn }).out)).toMatchObject({
      delphi: 'bridge-shard-1,vitest',
      hestia: 'linux',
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

  it("CI_NIGHTLY_LANES=on: the nightly sends nothing to Delphi, Cyclops or Hestia; browser stays Titan's; the Linux lane is titan-b's", () => {
    const s = setup()
    const r = s.run('plan', { ...nightly(s), ...everySwitchOn, CI_NIGHTLY_LANES: 'on' })
    expect(r.code, r.err).toBe(0)
    expect(outputsAll(r.out)).toEqual({
      ...outputsAll(today(s.real)),
      linux_titan: 'nightly',
      linux_titan_off: '',
    })
    // a push, with the lanes armed and no quick mode, is the plan of a push (the control for the schedule-only rule)
    expect(outputsAll(s.run('plan', { ...push(s.real), ...everySwitchOn, CI_NIGHTLY_LANES: 'on' }).out)).toMatchObject({
      delphi: 'bridge-shard-1,vitest',
      hestia: 'linux',
    })
  })

  it('issue 437: only the nightly plans linux-titan (which now waits for browser-titan): a push, a plain dispatch and the hostile run never set it', () => {
    const s = setup()
    const on = { ...everySwitchOn, CI_NIGHTLY_LANES: 'on' }
    for (const ev of [
      push(s.real),
      { ...push(s.real), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: 'main' },
      { ...nightly(s), CI_HOSTILE: '1' },
    ]) {
      const r = s.run('plan', { ...ev, ...on })
      expect(r.code, r.err).toBe(0)
      expect(r.out, JSON.stringify(ev)).not.toContain('linux_titan')
    }
    // the control: the nightly does
    expect(s.run('plan', { ...nightly(s), ...on }).out).toContain('linux_titan=nightly')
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
    expect(outputsAll(r.out)).toMatchObject({ hestia: '', delphi: '', linux_titan: 'nightly' })
  })

  it('titan-b offline or paused: no linux-titan job (it would queue for ever), and the reason is planned for the not-tested post', () => {
    for (const runners of [
      [
        'online\tself-hosted,macOS,ARM64,talos-ci',
        'online\tself-hosted,Linux,X64,talos-ci-linux',
        'offline\tself-hosted,Linux,X64,talos-ci-linux-b',
      ],
      ['online\tself-hosted,macOS,ARM64,talos-ci', 'online\tself-hosted,Linux,X64,talos-ci-linux'], // the paused distro has no runner at all
    ]) {
      const s = setup()
      s.runners(runners)
      const r = s.run('plan', { ...nightly(s), CI_NIGHTLY_LANES: 'on' })
      expect(r.code, r.err).toBe(0)
      const o = outputsAll(r.out)
      expect(o.linux_titan).toBe('')
      expect(o.linux_titan_off).toMatch(/runner is offline|no runner of this repository has that label/)
      // browser's lane is Titan's first runner: it still starts
      expect(o).toMatchObject({ browser_titan: 'local-ci', delphi: '', hestia: '' })
      expect(r.err).toContain('no runner labelled talos-ci-linux-b is online')
    }
    // an unreadable runner list reads as offline, as everywhere else
    const u = setup()
    u.runnersFail()
    expect(outputsAll(u.run('plan', { ...nightly(u), CI_NIGHTLY_LANES: 'on' }).out).linux_titan).toBe('')
  })

  it('a nightly that skips itself (a dispatched nightly of the day already ran) plans no lane either', () => {
    const s = setup()
    const day = new Date()
    const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    mkdirSync(join(s.T, 'home/.cache/talos-ci/nightly-dispatch'), { recursive: true })
    writeFileSync(join(s.T, `home/.cache/talos-ci/nightly-dispatch/nightly-${date}`), '')
    const o = outputsAll(s.run('plan', { ...nightly(s), CI_NIGHTLY_LANES: 'on' }).out)
    expect(o).toMatchObject({ linux_titan: '', linux_titan_off: '', browser_titan: '', remote_jobs: '' })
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
    it("a dispatch is never quick: the release's full run", () => {
      const s = setup()
      const d = { ...push(s.real), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: s.real }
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
      const part = lemnos(s, nightly(s), { CI_NIGHTLY_LANES: 'on', CI_RUN_JOBS: 'linux', CI_RUN_PREFIX: 'report-ci' })
      expect(s.run('run', part).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full --jobs linux\n`)
      expect(s.called()).toContain('CI_STATUS_PREFIX=report-ci\n')
      expect(s.called()).toContain('TALOS_RELEASE_DRYRUN=\n')
      expect(s.run('run', lemnos(s, nightly(s), { CI_NIGHTLY_LANES: 'on', CI_HOSTILE: '1' })).code).toBe(0)
      expect(s.called()).toContain(`args: --ref ${s.real} --sha ${s.real} --full\n`)
    })
    it("check as titan-b's report-only copy posts under report-ci (nightly-ci/report-check), never a part or local-ci", () => {
      const s = setup()
      const env = lemnos(s, nightly(s), { CI_NIGHTLY_LANES: 'on', CI_RUN_JOBS: 'check', CI_RUN_PREFIX: 'report-ci' })
      expect(s.run('run', env).code).toBe(0)
      expect(s.called()).toContain(`--jobs check\n`)
      expect(s.called()).toContain('CI_STATUS_PREFIX=report-ci\n')
      expect(s.called()).toContain('CI_TITAN_PART=\n') // report-only: a Titan red is not converted into the Mac's
    })
  })

  describe('lane-offline: a lane whose runner is offline is "not tested", never green', () => {
    const env = (s: { real: string }, extra: Record<string, string> = {}) => ({
      ...push(s.real),
      GITHUB_EVENT_NAME: 'schedule',
      CI_PLAN_SHA: s.real,
      CI_LANE_OFF_WHY: 'its runner is offline',
      CI_STATUS_URL: `${ATTEMPT}lemnos`,
      TALOS_CI_SCHEDULE_QUIET_HOURS: 'off',
      ...extra,
    })
    it("posts both of the lane's contexts under nightly-ci/ as an error that says not tested", () => {
      const s = setup()
      const r = s.run('lane-offline', env(s))
      expect(r.code, r.err).toBe(0)
      const posts = s.ghPosts().trim().split('\n')
      expect(posts).toHaveLength(2)
      expect(posts.map((l) => /context=(\S+)/.exec(l)?.[1]).sort()).toEqual([
        'nightly-ci/report-check',
        'nightly-ci/report-linux',
      ])
      for (const l of posts) {
        expect(l).toContain('state=error')
        expect(l).not.toContain('state=success')
        expect(l).toMatch(/description=not tested: RUNNER: titan-b offline \(its runner is offline\)/)
      }
      // the lane's own line in the nightly log
      const log = readFileSync(join(s.T, 'home/.cache/talos-ci/logs/nightly/lanes.log'), 'utf8')
      expect(log).toContain('lane=linux-titan not-tested (its runner is offline)')
    })
    it('only the nightly has lanes: a push or the hostile run posts nothing', () => {
      const s = setup()
      expect(s.run('lane-offline', env(s, { GITHUB_EVENT_NAME: 'push' })).code).toBe(0)
      expect(s.run('lane-offline', env(s, { CI_HOSTILE: '1' })).code).toBe(0)
      expect(s.ghPosts()).toBe('')
    })
    it('an error that cannot be posted fails the step loudly', () => {
      const s = setup({ gh: 'exit 1' })
      const r = s.run('lane-offline', env(s))
      expect(r.code).toBe(1)
      expect(r.err).toContain('could not post the error for nightly-ci/report-check')
    })
  })

  describe('nightly-verdict: a night with a lane that was not tested (or red) must not read as green (issue 437)', () => {
    const RUN = 'https://example.test/r/actions/runs/9'
    const LANES = ['check', 'mobile', 'desktop', 'browser', 'report-check', 'report-linux']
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
        'an error "not tested" (browser did not get its Titan slot)',
        'browser',
        'error',
        'not tested: RUNNER: no Titan slot within 45 min',
        'not tested',
      ],
      ['a red lane', 'report-check', 'failure', 'failed on titan', 'red'],
      ['a lane still pending after every job ended', 'desktop', 'pending', 'running on ci-runner', 'still pending'],
    ])('%s: exit 1, naming the lane and why', (_n, lane, state, desc, word) => {
      const s = setup()
      s.rows([`nightly-ci/${lane}\t${state}\t${RUN}/attempts/1#browser-titan\t${desc}`, ...allOk()])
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
      s.rows(allOk().filter((l) => !l.startsWith('nightly-ci/browser')))
      const r = s.run('nightly-verdict', env(s))
      expect(r.code).toBe(1)
      expect(r.out).toMatch(/nightly-ci\/browser.*no status of this run/)
    })
    it("the newest status of this run decides (a later pass replaces an earlier error), and another run's or another id's status is none of this run's", () => {
      const s = setup()
      s.rows([
        `nightly-ci/browser\tsuccess\t${RUN}/attempts/2#browser-titan\tpassed on titan in 900s`,
        `nightly-ci/browser\terror\t${RUN}/attempts/1#browser-titan\tnot tested: RUNNER: x`,
        ...allOk().filter((l) => !l.startsWith('nightly-ci/browser')),
      ])
      expect(s.run('nightly-verdict', env(s)).code).toBe(0)
      const t = setup()
      t.rows([
        `nightly-ci/browser\tsuccess\thttps://example.test/r/actions/runs/99/attempts/1#lemnos\tother run`,
        ...allOk().filter((l) => !l.startsWith('nightly-ci/browser')),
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
