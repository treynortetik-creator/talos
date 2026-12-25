// gate-reads: .github/workflows/ci.yml .github/workflows/ci-runner.yml
// scripts/ci-runner.sh (the glue for .github/workflows/ci-runner.yml) and the workflow files themselves. The script is tested by
// running it, with a fake `gh`, `caffeinate`, `sysctl` and tools on the PATH and a fake ci-local.sh that writes down how it was
// called. The workflows are plain text, so what is checked is what they say: their triggers, their token, their pins.
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { RUNNER_VARS } from './ci-test-env'
import { spawnAsync } from './run-async.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const script = join(here, 'ci-runner.sh')
// The self-hosted runner workflow is left out of the public export (a public repository should not hand pull requests to a
// self-hosted runner), so the tests that read it run only where the file exists.
const runnerYmlPath = join(root, '.github/workflows/ci-runner.yml')
const hasRunnerYml = existsSync(runnerYmlPath)
const runnerYml = hasRunnerYml ? readFileSync(runnerYmlPath, 'utf8') : ''
const itRunnerYml = hasRunnerYml ? it : it.skip
const ciYml = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'cir-'))
  dirs.push(d)
  return d
}
/** A bin dir of fake tools: each is a bash body. */
function bin(tools: Record<string, string>) {
  const b = scratch()
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(b, name), `#!/bin/bash\n${body}\n`)
    chmodSync(join(b, name), 0o755)
  }
  return b
}
const CLEAN = ['PATH', 'TMPDIR'] // nothing of the real environment's GitHub or CI settings leaks in
function env(extra: Record<string, string> = {}, path?: string): Record<string, string> {
  const e: Record<string, string> = {}
  for (const k of CLEAN) if (process.env[k]) e[k] = process.env[k] as string
  if (path) e.PATH = `${path}:${e.PATH}`
  return { ...e, ...extra }
}
async function sh(code: string, extra: Record<string, string> = {}, path?: string) {
  const r = await spawnAsync('bash', ['-c', `. "${script}"\n${code}`], { env: env(extra, path), encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
async function run(sub: string, extra: Record<string, string> = {}, path?: string, scriptPath = script) {
  const r = await spawnAsync('bash', [scriptPath, sub], { env: env(extra, path), encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

const SHA = 'a'.repeat(40)
const prEnv = {
  GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_REPOSITORY: 'owner/talos-app',
  PR_NUMBER: '12',
  PR_HEAD_SHA: SHA,
  PR_HEAD_REPO: 'owner/talos-app',
}

describe.concurrent('a test never inherits the outer run', () => {
  // The suites run inside a ci-runner.yml job, so every variable that workflow sets is in their environment; a copy of
  // ci-runner.sh or ci-local.sh under test that read one (CI_PLAN_SHA, say) would test or post for the real commit.
  itRunnerYml('cleanEnv drops every variable ci-runner.yml sets', () => {
    const set = [...new Set([...runnerYml.matchAll(/^ +([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]))]
    expect(set.length).toBeGreaterThan(10)
    expect(set.filter((k) => !(RUNNER_VARS as readonly string[]).includes(k))).toEqual([])
  })
})

describe.concurrent('ci-runner.sh guard: a PR never runs here, plain refs do', () => {
  it('refuses a well-formed same-repo PR, for guard and for plan, with the reason', async () => {
    // A branch cut before the PR move still carries a workflow that starts the self-hosted jobs; the base's script stops them.
    for (const sub of ['guard', 'plan']) {
      const r = await run(sub, prEnv)
      expect(r.code, sub).toBe(1)
      expect(r.err, sub).toMatch(/refusing: a pull request runs on the hosted pr-hosted job \(ci-runner\.yml\)/)
      expect(r.err, sub).toMatch(/cut the branch from the current base/)
    }
  })

  it('refuses every other PR too: a fork, a draft, a bad number or sha', async () => {
    for (const extra of [
      { PR_HEAD_REPO: 'someone/talos-app' },
      { PR_HEAD_REPO: '' },
      { PR_DRAFT: 'true' },
      { PR_NUMBER: '12; id' },
      { PR_NUMBER: '' },
      { PR_HEAD_SHA: 'abc123' },
      { GITHUB_REPOSITORY: '' },
    ]) {
      expect((await run('guard', { ...prEnv, ...extra })).code, JSON.stringify(extra)).toBe(1)
    }
  })

  it('refuses a dispatch ref that could be an option or a command', async () => {
    for (const ref of [
      '',
      '--help',
      '-x',
      'a b',
      'a;b',
      '$(id)',
      '`id`',
      'a..b',
      'a//b',
      "a'b",
      'a\nb',
      'x'.repeat(201),
    ]) {
      const r = await run('guard', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: ref })
      expect(r.code, JSON.stringify(ref)).toBe(1)
    }
  })
})

describe.concurrent('ci-runner.sh guard: the nightly schedule tests main, as a full sha', () => {
  const nightly = {
    GITHUB_EVENT_NAME: 'schedule',
    GITHUB_REPOSITORY: 'owner/talos-app',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: SHA,
  }
  it('refuses another ref, a short or odd sha, and no repository', async () => {
    expect((await run('guard', { ...nightly, GITHUB_REF: 'refs/heads/feat/x' })).code).toBe(1)
    expect((await run('guard', { ...nightly, GITHUB_SHA: SHA.slice(0, 7) })).code).toBe(1)
    expect((await run('guard', { ...nightly, GITHUB_SHA: `${SHA.slice(1)};` })).code).toBe(1)
    expect((await run('guard', { ...nightly, GITHUB_REPOSITORY: '' })).code).toBe(1)
  })
})

describe.concurrent('ci-runner.sh guard: a push is tested only when it made refs/heads/main', () => {
  const push = {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REPOSITORY: 'owner/talos-app',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: SHA,
  }
  it('refuses any other ref, a tag called main, and a missing ref, with the reason', async () => {
    for (const ref of [
      'refs/heads/feat/x',
      'refs/heads/main2',
      'refs/heads/main/x',
      'refs/tags/main',
      'main',
      'refs/pull/12/merge',
      '',
    ]) {
      const r = await run('guard', { ...push, GITHUB_REF: ref })
      expect(r.code, JSON.stringify(ref)).toBe(1)
      expect(r.err, JSON.stringify(ref)).toContain('only refs/heads/main')
    }
  })
})

describe.concurrent('ci-runner.sh run: the call into ci-local.sh', () => {
  /** A repo with an origin, a fake ci-local.sh that records its arguments and the settings it was given, and fake tools. */
  function setup() {
    const T = scratch()
    const git = (cwd: string, ...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
        cwd,
        encoding: 'utf8',
      }).trim()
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
    // refs/pull/12/head on the origin points where the test says (a made-up sha is fine for ls-remote: it only reads refs).
    execFileSync('git', ['--git-dir', origin, 'update-ref', 'refs/pull/12/head', git(clone, 'rev-parse', 'HEAD')])
    const real = git(clone, 'rev-parse', 'HEAD')
    const copy = join(clone, 'scripts/ci-runner.sh')
    writeFileSync(copy, readFileSync(script, 'utf8'))
    cpSync(join(here, 'ci-runner'), join(clone, 'scripts/ci-runner'), { recursive: true }) // what the script sources: the scheduled run's skips
    mkdirSync(join(clone, '.github/workflows'), { recursive: true }) // the bun pin is read from ci.yml
    writeFileSync(join(clone, '.github/workflows/ci.yml'), ciYml)
    const fakeLocal = join(T, 'fake-ci-local.sh')
    writeFileSync(
      fakeLocal,
      `#!/bin/bash
{ echo "args: $*"; echo "bun: $(bun --version) ($(command -v bun))"; for v in CI_REPO CI_STATUS_WHERE CI_WT_BASE TALOS_CI_CACHE CI_STATUS_URL TALOS_CI_FORCE_DESKTOP TALOS_CI_FORCE_MOBILE TALOS_FUZZ_MS CI_NIGHTLY CI_HOSTILE CI_SETTLE CI_WORKERS; do echo "$v=\${!v}"; done; } > "$CALLS"\n`,
    )
    // `gh` answers the one question a run asks (is the PR still open); never the real GitHub.
    const b = bin({
      caffeinate: 'echo "caffeinate $*" >> "$CALLS.caff"; exit 0',
      gh: 's=open; [ -n "$GH_PR_STATE" ] && s=$GH_PR_STATE; echo $s',
      bun: `echo ${/bun-version: ([\d.]+)/.exec(ciYml)?.[1]}`, // the pinned bun, as the workflow's tools step leaves it
    })
    return { T, copy, fakeLocal, b, real, calls: join(T, 'calls') }
  }
  const home = () => scratch()

  it('refuses to start ci-local.sh when the bun on PATH is not the pin and the cache has no copy of it', async () => {
    const s = setup()
    const r = await run(
      'run',
      {
        ...{ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'owner/talos-app', INPUT_REF: 'feat/x' },
        GH_TOKEN: 't',
        HOME: home(),
        CALLS: s.calls,
        CI_LOCAL_SCRIPT: s.fakeLocal,
      },
      `${bin({ bun: 'echo 9.9.9' })}:${s.b}`,
      s.copy,
    )
    expect(r.code).toBe(1)
    expect(r.err).toContain('bun 9.9.9')
    expect(existsSync(s.calls)).toBe(false)
  })

  it("a dispatch run calls it with --ref, with the runner's settings, its scratch under the cache", async () => {
    const s = setup()
    const h = home()
    const r = await run(
      'run',
      {
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REPOSITORY: 'owner/talos-app',
        INPUT_REF: 'feat/x',
        GH_TOKEN: 't',
        HOME: h,
        CALLS: s.calls,
        CI_LOCAL_SCRIPT: s.fakeLocal,
        CI_STATUS_URL: 'https://example.test/run/1',
      },
      s.b,
      s.copy,
    )
    expect(r.code).toBe(0)
    const c = readFileSync(s.calls, 'utf8')
    expect(c).toContain('args: --ref feat/x\n')
    expect(c).toContain('CI_REPO=owner/talos-app')
    expect(c).toContain('CI_STATUS_WHERE=ci-runner')
    expect(c).toContain(`TALOS_CI_CACHE=${h}/.cache/talos-ci`)
    expect(c).toContain(`CI_WT_BASE=${h}/.cache/talos-ci/wt`)
    expect(c).toContain('CI_STATUS_URL=https://example.test/run/1')
    // ci-local.sh runs the cache's copy of the pinned bun, first on PATH, and the step's log says which
    const pin = /bun-version: ([\d.]+)/.exec(ciYml)?.[1] as string
    expect(c).toContain(`bun: ${pin} (${h}/.cache/talos-ci/bun-bin/${pin}/bun)`)
    expect(r.out).toContain(`ci-runner: bun: ${pin} (${h}/.cache/talos-ci/bun-bin/${pin}/bun)`)
  })

  it('the nightly run tests the sha main had when it started, with --full, so nothing is skipped', async () => {
    const s = setup()
    const r = await run(
      'run',
      {
        GITHUB_EVENT_NAME: 'schedule',
        GITHUB_REPOSITORY: 'owner/talos-app',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: s.real,
        INPUT_JOBS: 'desktop', // a dispatch input never narrows the nightly
        TALOS_CI_SCHEDULE_QUIET_HOURS: 'off', // the time of day decides nothing here
        GH_TOKEN: 't',
        HOME: home(),
        CALLS: s.calls,
        CI_LOCAL_SCRIPT: s.fakeLocal,
      },
      s.b,
      s.copy,
    )
    expect(r.code, r.err).toBe(0)
    expect(readFileSync(s.calls, 'utf8')).toContain(`args: --ref ${s.real} --full\n`)
    // the long security fuzz: 60 s nightly instead of 8 s
    expect(readFileSync(s.calls, 'utf8')).toContain('TALOS_FUZZ_MS=60000\n')
    // and it posts under nightly-ci/ only: ci-local.sh gets CI_NIGHTLY=1
    expect(readFileSync(s.calls, 'utf8')).toContain('CI_NIGHTLY=1\n')
  })

  it('a fork never reaches ci-local.sh', async () => {
    const s = setup()
    const r = await run(
      'run',
      {
        ...prEnv,
        PR_HEAD_REPO: 'someone/talos-app',
        PR_HEAD_SHA: s.real,
        GH_TOKEN: 't',
        HOME: home(),
        CALLS: s.calls,
        CI_LOCAL_SCRIPT: s.fakeLocal,
      },
      s.b,
      s.copy,
    )
    expect(r.code).toBe(1)
    expect(existsSync(s.calls)).toBe(false)
  })

  it('without a token it stops: statuses could not be posted, and a green with no statuses would mislead', async () => {
    const s = setup()
    const r = await run(
      'run',
      {
        ...{ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'owner/talos-app', INPUT_REF: 'feat/x' },
        HOME: home(),
        CALLS: s.calls,
        CI_LOCAL_SCRIPT: s.fakeLocal,
      },
      s.b,
      s.copy,
    )
    expect(r.code).toBe(1)
    expect(r.err).toContain('GH_TOKEN is not set')
    expect(existsSync(s.calls)).toBe(false)
  })
})

describe.concurrent("ci-runner.sh sweep: a status this run left pending is closed, nobody else's is touched", () => {
  const url = 'https://example.test/actions/runs/7'
  const fakeGh = (rows: string, readFails = false) => {
    const T = scratch()
    const b = bin({
      gh: `if [ "$1 $2" = "api -X" ]; then echo "$*" >> "${T}/posts"; exit 0; fi
${readFails ? 'exit 1' : `printf '%b' '${rows}'`}`,
    })
    return {
      b,
      posts: () => (existsSync(join(T, 'posts')) ? readFileSync(join(T, 'posts'), 'utf8').trim().split('\n') : []),
      T,
    }
  }
  const envFor = (T: string) => {
    writeFileSync(join(T, 'sha'), `${SHA}\n`)
    return { GITHUB_REPOSITORY: 'owner/talos-app', CI_STATUS_URL: url, CI_SHA_FILE: join(T, 'sha') }
  }

  it("posts error for a local-ci status that is pending and carries this run's link, and for nothing else", async () => {
    const g = fakeGh(
      `${[
        `local-ci/check\tpending\t${url}`, // ours, pending: closed
        `local-ci/mod\tpending\t${url}`, // ours, pending: closed
        `local-ci/browser\tsuccess\t${url}`, // ours, done
        `local-ci/image\tpending\thttps://example.test/actions/runs/8`, // a newer run's
        'local-ci/desktop\tpending\t', // the Mac's own run (no link)
        `ci/other\tpending\t${url}`, // not a local-ci context
        `report-ci/fast\tpending\t${url}`, // ours, pending: closed too (it is ours, though outside the verdict)
        `ci-part/bridge-shard-2\tpending\t${url}`, // ours, a part of check posted from another machine: closed too
      ].join('\\n')}\\n`,
    )
    const r = await run('sweep', envFor(g.T), g.b)
    expect(r.code).toBe(0)
    const posts = g.posts()
    expect(posts).toHaveLength(4)
    expect(posts.join('\n')).toMatch(/context=report-ci\/fast/)
    expect(posts.join('\n')).toMatch(/context=ci-part\/bridge-shard-2/)
    expect(posts.join('\n')).toMatch(/context=local-ci\/check/)
    expect(posts.join('\n')).toMatch(/context=local-ci\/mod/)
    expect(
      posts.every(
        (p) =>
          p.includes('state=error') &&
          p.includes(`target_url=${url}`) &&
          p.includes(`repos/owner/talos-app/statuses/${SHA}`),
      ),
    ).toBe(true)
    expect(r.out).toContain('closed 4 status(es)')
  })
})

describe.concurrent('ci-runner.sh verdict: the last verdict on main, and why newer commits have none', () => {
  const ok = (c: string) => `local-ci/${c}\tsuccess\tpassed on ci-runner in 40s`
  const five = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is cut: ad-hoc live runs, docs/CI-LOCAL.md
  const allPassed = five.map(ok)
  const classify = async (lines: string[]) =>
    (await sh(`ci_classify <<'X'\n${lines.join('\n')}\nX`)).out.replace(/\n$/, '').split('\t')

  describe('the grading of one commit (ci_classify)', () => {
    it('all five contexts, each "passed on ...", is green', async () => {
      expect((await classify(allPassed))[0]).toBe('green')
    })
    describe('local-ci/nyx: required when the run posted it, never when it did not', () => {
      const skipped = (c: string) => `local-ci/${c}\tsuccess\tskipped: no ${c} inputs changed since abc1234`
      const nyxOnly = (nyx: string) => [...five.map(skipped), nyx]
      it('a Nyx-only plan (the five skipped as unaffected) with nyx red is red', async () => {
        expect((await classify(nyxOnly('local-ci/nyx\tfailure\tfailed on ci-runner')))[0]).toBe('red')
        expect((await classify(nyxOnly('local-ci/nyx\tpending\trunning')))[0]).toBe('pending')
        expect((await classify(nyxOnly('local-ci/nyx\terror\tcancelled')))[0]).toBe('interrupted')
      })
    })
    it('a cancelled run\'s "not tested:" error is no verdict, never red or green; a real failure beside it is still red', async () => {
      const cancelled = five.map(
        (c) => `local-ci/${c}\terror\tnot tested: run cancelled before this job reported (on ci-runner); re-run`,
      )
      expect((await classify(cancelled))[0]).not.toMatch(/^(red|green)$/)
      const half = allPassed.map((l, i) => (i < 3 ? l : (cancelled[i] as string)))
      expect((await classify(half))[0]).not.toMatch(/^(red|green)$/)
      const red = [`local-ci/check\tfailure\tfailed on ci-runner`, ...cancelled.slice(1)]
      expect((await classify(red))[0]).toBe('red')
    })

    it('a missing context is never green: a stubbed job or a shortened JOBS list leaves one out', async () => {
      for (const gone of five) {
        const r = await classify(allPassed.filter((l) => !l.startsWith(`local-ci/${gone}\t`)))
        expect(r[0], gone).toBe('partial')
        expect(r[1], gone).toContain(gone)
      }
      expect((await classify(allPassed.slice(0, 3)))[0]).toBe('partial') // JOBS cut to three
    })
    it('a skipped job is never green, whatever the reason it gives', async () => {
      for (const why of [
        'skipped (no desktop changes)',
        'skipped (swift is not installed)',
        'passed',
        'skipped (passed on a rumour)',
        '',
      ]) {
        const r = await classify([...allPassed.slice(0, 3), `local-ci/desktop\tsuccess\t${why}`, ok('mobile')])
        expect(r[0], why).toBe('skipped')
        expect(r[1], why).toContain('desktop')
      }
    })
    it('that skip is read only as exactly those words, and never for check, the job that always runs', async () => {
      const withDesktop = (d: string) => [...allPassed.slice(0, 3), `local-ci/desktop\tsuccess\t${d}`, ok('mobile')]
      for (const d of [
        'skipped: no affected files.',
        'skipped: no affected files, passed on ci-runner',
        'Skipped: no affected files',
        'skipped (no affected files)',
        ' skipped: no affected files',
      ]) {
        expect((await classify(withDesktop(d)))[0], d).toBe('skipped')
      }
      const checkSkipped = allPassed.map((l) =>
        l.startsWith('local-ci/check\t') ? 'local-ci/check\tsuccess\tskipped: no affected files' : l,
      )
      expect((await classify(checkSkipped))[0]).toBe('skipped')
      expect((await classify(checkSkipped))[1]).toContain('check')
    })
    it('pending, failed and errored contexts are not green, and each is named', async () => {
      const swap = (c: string, state: string, d = 'x') =>
        allPassed.map((l) => (l.startsWith(`local-ci/${c}\t`) ? `local-ci/${c}\t${state}\t${d}` : l))
      expect(await classify(swap('image', 'pending'))).toEqual(['pending', 'still pending: image'])
      // a job already in error is named while others are unfinished, or never reported
      const err = swap('image', 'error', 'not tested: failed there')
      expect(
        await classify([...err.filter((r) => !r.startsWith('local-ci/mod\t')), 'local-ci/mod\tpending\trunning']),
      ).toEqual(['pending', 'still pending: mod; error state: image'])
      expect(await classify(err.filter((r) => !r.startsWith('local-ci/mod\t')))).toEqual([
        'partial',
        'never reported: mod; error state: image',
      ])
      expect((await classify(swap('mod', 'failure')))[0]).toBe('red')
      expect((await classify(swap('mod', 'failure')))[1]).toContain('failed: mod')
      expect((await classify(swap('mod', 'error')))[0]).toBe('interrupted')
      expect((await classify(swap('mod', 'brand-new-state')))[0]).toBe('interrupted') // an unknown value degrades to not-green
    })
    it('a final failure is RED even when other jobs never reported, were skipped or errored; nothing hides it', async () => {
      const failMod = allPassed.map((l) => (l.startsWith('local-ci/mod\t') ? 'local-ci/mod\tfailure\tx' : l))
      const noMobile = failMod.filter((l) => !l.startsWith('local-ci/mobile\t'))
      const r1 = await classify(noMobile)
      expect(r1[0]).toBe('red')
      expect(r1[1]).toContain('failed: mod')
      expect(r1[1]).toContain('never reported: mobile')
      const skippedToo = failMod.map((l) =>
        l.startsWith('local-ci/desktop\t') ? 'local-ci/desktop\tsuccess\tskipped (x)' : l,
      )
      expect((await classify(skippedToo))[0]).toBe('red')
      expect((await classify(skippedToo))[1]).toContain('skipped: desktop')
      const errToo = failMod.map((l) => (l.startsWith('local-ci/image\t') ? 'local-ci/image\terror\tx' : l))
      expect((await classify(errToo))[0]).toBe('red')
      expect((await classify(errToo))[1]).toContain('error state: image')
    })
    it('other contexts are ignored, and the first of a repeated context (the newest) wins', async () => {
      expect((await classify(['ci/other\tfailure\tx', ...allPassed]))[0]).toBe('green')
      expect((await classify(['local-ci/mod\tfailure\tnew', ...allPassed]))[0]).toBe('red')
      expect((await classify([...allPassed, 'local-ci/mod\tfailure\told']))[0]).toBe('green')
    })
    it('hostile description text is data: it cannot turn a skip into a pass', async () => {
      const r = await classify([
        ...allPassed.slice(0, 4),
        'local-ci/mobile\tsuccess\t$(touch /tmp/x); passed on\tpassed on x',
      ])
      expect(r[0]).toBe('skipped')
    })
  })

  // A fake `gh api` that answers the three questions the verdict asks from fixture files, and fails like GitHub does (exit 1) for
  // anything not in them. It prints what the real call prints after --jq.
  function world(commits: string[], statuses: Record<string, string[]>, runs: Record<string, string[]> = {}) {
    const fix = scratch()
    writeFileSync(join(fix, 'commits'), `${commits.join('\n')}\n`)
    for (const [k, v] of Object.entries(statuses)) writeFileSync(join(fix, `status-${k}`), `${v.join('\n')}\n`)
    for (const [k, v] of Object.entries(runs)) writeFileSync(join(fix, `runs-${k}`), `${v.join('\n')}\n`)
    const b = bin({
      // Like GitHub, a status read gives 30 rows unless the call asks for per_page=100 and --paginate.
      gh: `[ "$1" = api ] || exit 1
paginate=0; path=
for a in "$@"; do case "$a" in --paginate) paginate=1 ;; repos/*) path="$a" ;; esac; done
echo "$path" >> "$FIX/calls"
limit=100000
case "$path" in
  repos/owner/talos-app/commits\\?sha=main\\&per_page=*) pp="\${path##*per_page=}"; head -n "$pp" "$FIX/commits" > "$FIX/page"; f="$FIX/page" ;;
  repos/owner/talos-app/commits/*/status | repos/owner/talos-app/commits/*/status\\?per_page=*)
    s="\${path%%/status*}"; f="$FIX/status-\${s##*/}"
    case "$path" in *per_page=100) [ "$paginate" = 1 ] || limit=100 ;; *) limit=30 ;; esac ;;
  repos/owner/talos-app/actions/runs\\?head_sha=*) s="\${path#*head_sha=}"; f="$FIX/runs-\${s%%&*}" ;;
  *) exit 1 ;;
esac
[ -f "$f" ] || exit 1
head -n "$limit" "$f"`,
    })
    const go = async (args: string[] = []) => {
      const r = await spawnAsync('bash', [script, 'verdict', ...args], {
        env: env({ GITHUB_REPOSITORY: 'owner/talos-app', FIX: fix }, b),
        encoding: 'utf8',
      })
      return {
        code: r.status,
        out: r.stdout,
        err: r.stderr,
        calls: existsSync(join(fix, 'calls')) ? readFileSync(join(fix, 'calls'), 'utf8') : '',
      }
    }
    return { go }
  }
  const c = (ch: string) => ch.repeat(40)
  const [A, B] = ['a', 'b'].map(c)

  it('reads every status of a commit: local-ci rows past the first 30, and past the first 100, still count', async () => {
    // 110 other rows come first, so the five local-ci rows sit after row 100: only a --paginate read sees them
    const noise = Array.from({ length: 110 }, (_, i) => `ci/other-${i}\tsuccess\tok`)
    const w = world([A], { [A]: [...noise, ...allPassed] })
    const r = await w.go()
    expect(r.code).toBe(0)
    expect(r.out).toContain('last verdict: aaaaaaa GREEN')
    expect(r.calls).toContain('per_page=100')
  })

  it('a red verdict is printed as red with the failed job named, exit 1; it is a verdict, so older commits are not read', async () => {
    const w = world([A, B], {
      [A]: allPassed.map((l) =>
        l.replace(
          'local-ci/image\tsuccess\tpassed on ci-runner in 40s',
          'local-ci/image\tfailure\tfailed on ci-runner',
        ),
      ),
      [B]: allPassed,
    })
    const r = await w.go()
    expect(r.code).toBe(1)
    expect(r.out).toContain('last verdict: aaaaaaa RED (failed: image')
    expect(r.out).toContain('newer commits with no verdict: none')
    expect(r.calls).not.toContain(B)
  })

  it('no verdict anywhere in the window is exit 2 and says so; it never prints green', async () => {
    const w = world([A, B], { [A]: [], [B]: allPassed.slice(0, 4) })
    const r = await w.go()
    expect(r.code).toBe(2)
    expect(r.out).toContain('last verdict: none in the last 100 (or all there are) commits')
    expect(r.out).not.toMatch(/GREEN|RED/)
    expect(r.out).toContain('never reported: mobile')
  })

  it('when GitHub cannot be read it says that, on stderr with exit 2, and prints no verdict line at all', async () => {
    const noCommits = await world([], {}).go()
    expect(noCommits.code).toBe(2)
    expect(noCommits.err).toContain('GitHub was not read')
    expect(noCommits.out).toBe('')
    const noStatus = await world([A, B], { [B]: allPassed }).go() // A's status read fails (a 404 or a network error), B is green
    expect(noStatus.code).toBe(2)
    expect(noStatus.err).toContain('statuses of aaaaaaa')
    expect(noStatus.out).not.toMatch(/GREEN/)
  })
})

describe.concurrent('the workflows', () => {
  const block = (yml: string, key: string) => {
    const lines = yml.split('\n')
    const i = lines.findIndex((l) => new RegExp(`^${key}:`).test(l))
    const out: string[] = []
    for (const l of lines.slice(i + 1)) {
      if (l && !/^\s/.test(l)) break
      out.push(l)
    }
    return out.join('\n')
  }

  it('ci.yml stays manual-only: the cloud overflow, not a trigger', () => {
    const on = block(ciYml, 'on')
    expect(on.trim()).toBe('workflow_dispatch:')
    expect(ciYml).not.toMatch(/pull_request|push:|schedule:/)
  })

  // the jobs of the split (docs/CI-MACHINES.md), parsed with Bun's YAML in a child: [name, its object]
  const jobs = (): Record<string, Record<string, unknown>> =>
    JSON.parse(
      execFileSync(
        'bun',
        [
          '-e',
          'console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text()).jobs))',
          runnerYmlPath,
        ],
        {
          encoding: 'utf8',
        },
      ),
    )

  itRunnerYml(
    'each job gets only the permissions it needs, and the only secrets are GITHUB_TOKEN and the runners token of plan',
    () => {
      expect(runnerYml).toMatch(/^permissions: \{\}$/m)
      const want: Record<string, Record<string, string>> = {
        plan: { contents: 'read' },
        'pr-hosted': { contents: 'read' }, // a PR's hosted job: fetch the PR head, nothing else (no statuses, no secret)
        ci: { statuses: 'write', contents: 'read', actions: 'write' }, // actions: read for the parts of check run elsewhere
        delphi: { statuses: 'write', contents: 'read' },
        cyclops: { statuses: 'write', contents: 'read' },
        'nightly-verdict': { contents: 'read', statuses: 'read' }, // the nightly's verdict: reads the lanes' statuses, writes nothing (issue 437)
        close: { actions: 'write' }, // cancel the run; it checks nothing out, so no code under test meets this token
        green: { contents: 'write', statuses: 'read', actions: 'read' }, // push refs/heads/green; actions: read for the run behind each status
        relays: { contents: 'read', deployments: 'read', statuses: 'read', actions: 'read' }, // reads each relay's deployments and the deployed commit's statuses after green; no write of any kind
        inbox: { contents: 'read', issues: 'write' }, // the lead's inbox issue; it runs only lead-inbox.sh flush, on main's code
      }
      const j = jobs()
      expect(Object.keys(j).sort()).toEqual(Object.keys(want).sort())
      for (const [name, perms] of Object.entries(want)) expect(j[name]?.permissions, name).toEqual(perms)
      const close = JSON.stringify(j.close)
      expect(close).not.toContain('actions/checkout')
      expect(close).not.toContain('scripts/')
      const secrets = [...runnerYml.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])
      expect(secrets.length).toBeGreaterThan(0)
      // the one other secret is plan's, for the runners list (scripts/ci-runner/online.sh): plan posts nothing and, on a PR, runs the BASE's
      // scripts; on a push or dispatch it runs the commit's own ci-runner.sh on this Mac, where the owner's gh login is reachable anyway.
      // It is in plan's env alone: no other job, and no step of plan, names it.
      expect(new Set(secrets)).toEqual(new Set(['GITHUB_TOKEN', 'CI_RUNNERS_TOKEN']))
      expect(secrets.filter((x) => x === 'CI_RUNNERS_TOKEN')).toHaveLength(1)
      expect(JSON.stringify((j.plan as { env: unknown }).env)).toContain('secrets.CI_RUNNERS_TOKEN')
      for (const [name, job] of Object.entries(j))
        if (name !== 'plan') expect(JSON.stringify(job), name).not.toContain('CI_RUNNERS_TOKEN')
      expect(JSON.stringify((j.plan as { steps: unknown }).steps)).not.toContain('CI_RUNNERS_TOKEN')
      expect(runnerYml).not.toMatch(/GH_TOKEN: \$\{\{ (?!secrets\.GITHUB_TOKEN)/)
    },
  )

  itRunnerYml(
    'only the steps that talk to GitHub get the token: superseded, dispatch-wait, schedule-yield, run, alert, sweep, close, green, relays and inbox',
    () => {
      const withToken = runnerYml.split('\n      - ').filter((s) => s.includes('GH_TOKEN'))
      // run and sweep in ci and in each of the remote jobs (delphi, cyclops), ci's superseded, dispatch-wait, alert,
      // schedule-yield, close, green, relays, and inbox, plus nightly-verdict's read
      expect(withToken).toHaveLength(15)
      for (const step of withToken)
        expect(step).toMatch(
          /scripts\/ci-runner\.sh run|ci-runner\.sh superseded|ci-runner\.sh dispatch-wait|ci-runner\.sh schedule-yield|ci-runner\.sh alert|ci-runner\.sh sweep|ci-runner\.sh nightly-verdict|ci-runner\.sh green|ci-runner\.sh relays|lead-inbox\.sh flush|Cancel the run/,
        )
    },
  )

  itRunnerYml(
    "the inbox job: after ci on Lemnos's runner, main's own code, only lead-inbox.sh flush; alone holds issues: write",
    () => {
      const j = jobs()
      const inbox = j.inbox as { needs?: string[]; if?: string; 'runs-on'?: string[]; steps: Record<string, unknown>[] }
      expect(inbox.needs).toEqual(['ci'])
      expect(inbox.if).toContain('always()')
      expect(inbox.if).toContain("github.event_name != 'pull_request'") // a PR writes no alert, and runs nothing here
      expect(inbox['runs-on']).toEqual(j.ci?.['runs-on']) // the same machine: the same ~/.cache/talos-ci/alerts
      const checkout = inbox.steps.find((s) => String(s.uses ?? '').startsWith('actions/checkout@')) as {
        with?: Record<string, unknown>
      }
      expect(checkout?.with?.ref).toBe('main') // never a dispatched branch's code
      expect(checkout?.with?.['persist-credentials']).toBe(false) // the token is never left in the shared .git/config
      const runs = inbox.steps.filter((s) => s.run && s.id !== 'runner-disk').map((s) => s.run)
      expect(runs).toEqual(['bash scripts/lead-inbox.sh flush'])
      for (const [name, job] of Object.entries(j))
        if (name !== 'inbox') expect((job.permissions as Record<string, string>)?.issues, name).toBeUndefined()
      expect(j.close?.needs).toContain('inbox') // close never cancels the run under a flush
      // ci-runner.sh posts nothing itself any more: the job that runs code under test holds no issue token
      expect(readFileSync(join(here, 'ci-runner/alert.sh'), 'utf8')).not.toContain('lead-inbox')
      expect(readFileSync(join(here, 'ci-runner.sh'), 'utf8')).not.toContain('ci_alert_inbox')
    },
  )

  itRunnerYml(
    'the delphi job sets CI_OWNER_MACHINE itself and runs the preflight before anything else of the run',
    () => {
      const j = jobs()
      const delphi = j.delphi as { env: Record<string, unknown>; steps: { name?: string; run?: string }[] }
      expect(String(delphi.env.CI_OWNER_MACHINE)).toBe('1')
      const names = delphi.steps.map((st) => st.name ?? st.run ?? '')
      const pre = names.findIndex((n) => /Preflight/.test(n))
      expect(pre).toBeGreaterThan(0)
      expect(pre).toBeLessThan(names.findIndex((n) => /Guard/.test(n)))
      expect(delphi.steps[pre]?.run).toBe('bash scripts/ci-runner.sh preflight')
      // every remote job refuses a fork in its first step and keeps the fork-and-draft if
      for (const m of ['delphi', 'cyclops']) {
        const job = j[m] as { if: string; steps: { name?: string }[] }
        expect(job.steps[0]?.name, m).toBe('Refuse a fork before fetching anything of it')
        expect(job.if, m).toContain(
          'github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft',
        )
      }
    },
  )

  itRunnerYml('runs on the self-hosted runner only, and a fork is refused twice over', () => {
    expect(runnerYml).toMatch(/runs-on: \[self-hosted, macOS, ARM64, talos-ci\]/)
    // the self-hosted plan never runs for a PR; a same-repo, non-draft PR runs only the hosted pr-hosted job (scripts/workflow-runners.test.ts)
    expect(runnerYml).toMatch(/if: github\.event_name != 'pull_request' # a PR runs the hosted pr-hosted job/)
    expect(runnerYml).toMatch(/^ {4}if: false /m) // pr-hosted is off
    expect(runnerYml).toMatch(/\$PR_HEAD_REPO" != "\$GITHUB_REPOSITORY"/)
    expect(runnerYml).toContain('scripts/ci-runner.sh guard')
    // The fork check comes before the checkout, so nothing of a fork is fetched to get refused.
    expect(runnerYml.indexOf('Refuse a fork')).toBeLessThan(runnerYml.indexOf('actions/checkout'))
  })

  itRunnerYml('no event field is spliced into a shell command: they reach the scripts as env', () => {
    const lines = runnerYml.split('\n')
    let inRun = false
    let indent = 0
    for (const l of lines) {
      const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(l)
      if (m) {
        expect(m[2], l).not.toContain('${{')
        inRun = m[2] === '|'
        indent = (m[1] ?? '').length
        continue
      }
      if (inRun) {
        if (l.trim() && l.search(/\S/) <= indent) inRun = false
        else expect(l, l).not.toContain('${{')
      }
    }
  })

  itRunnerYml('every action is pinned to a full commit sha, never a tag that can move; none is left on a tag', () => {
    const uses = [...runnerYml.matchAll(/^\s*(?:- )?uses: (\S+)/gm)].map((m) => m[1] as string)
    expect(uses.length).toBeGreaterThanOrEqual(5) // checkout and the tools in each job that runs code, the log upload
    for (const u of uses) expect(u, u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/)
  })

  itRunnerYml('a pull_request run takes its scripts from the BASE commit, never from the PR it tests', () => {
    const co = runnerYml.split('\n      - ').find((x) => x.includes('actions/checkout')) as string
    expect(co).toMatch(/ref: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.sha \}\}/)
    expect(co).not.toContain('head.sha')
    // The one way the PR's own copy is used: the base has no runner script yet (the PR that adds it), said out loud, before the guard.
    const boot = runnerYml.split('\n      - ').find((x) => x.includes('Bootstrap')) as string
    expect(boot).toContain("hashFiles('scripts/ci-runner.sh') == ''")
    expect(boot).toContain('::warning::')
    expect(runnerYml.indexOf('Bootstrap')).toBeGreaterThan(runnerYml.indexOf('actions/checkout'))
    expect(runnerYml.indexOf('Bootstrap')).toBeLessThan(runnerYml.indexOf('scripts/ci-runner.sh guard'))
  })

  itRunnerYml('a failing command on the left of a pipe fails the step (the default shell has no pipefail)', () => {
    expect(block(runnerYml, 'defaults')).toMatch(/run:\s+shell: bash\s*$/)
    expect(runnerYml).not.toMatch(/^\s+shell: (?!bash\s*$)/m)
  })
})

// local-ci/quick (CI_PUSH_MODE=quick, docs/CI-LOCAL.md "--quick"): not one of the five. Red or pending it is red or pending main, as a
// red local-ci/* is; passed it is no verdict at all and never green.
describe.concurrent('ci_classify and the quick check', () => {
  const five = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is cut: ad-hoc live runs, docs/CI-LOCAL.md
  const ok = (c: string) => `local-ci/${c}\tsuccess\tpassed on ci-runner in 40s`
  const classify = async (lines: string[]) =>
    (await sh(`ci_classify <<'X'\n${lines.join('\n')}\nX`)).out.replace(/\n$/, '').split('\t')
  const quick = (state: string, d = 'x') => `local-ci/quick\t${state}\t${d}`

  it('a failed quick check is red, whatever else is there (even nothing)', async () => {
    expect(await classify([quick('failure')])).toEqual([
      'red',
      'failed: quick; passed: none; never reported: check mod image desktop mobile',
    ])
    expect((await classify([quick('failure'), ...five.map(ok)]))[0]).toBe('red')
    expect((await classify([quick('failure'), ...five.map(ok)]))[1]).toContain('failed: quick')
    // and the five red beside a passed quick is red too
    expect((await classify([quick('success', 'passed on ci-runner'), 'local-ci/check\tfailure\tx']))[0]).toBe('red')
  })
  it('a passed quick check alone is class quick: no verdict, never green', async () => {
    const r = await classify([quick('success', 'passed on ci-runner in 90s')])
    expect(r[0]).toBe('quick')
    expect(r[0]).not.toMatch(/^(red|green)$/)
  })
})
