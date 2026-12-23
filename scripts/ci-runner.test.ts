// gate-reads: .github/workflows/ci.yml .github/workflows/ci-runner.yml
// scripts/ci-runner.sh (the glue for .github/workflows/ci-runner.yml) and the workflow files themselves. The script is tested by
// running it, with a fake `gh`, `caffeinate`, `sysctl` and tools on the PATH and a fake ci-local.sh that writes down how it was
// called. The workflows are plain text, so what is checked is what they say: their triggers, their token, their pins.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { killPid } from '../packages/testkit/src/pid-guard.ts'
import { RUNNER_VARS } from './ci-test-env'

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
function sh(code: string, extra: Record<string, string> = {}, path?: string) {
  const r = spawnSync('bash', ['-c', `. "${script}"\n${code}`], { env: env(extra, path), encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
function run(sub: string, extra: Record<string, string> = {}, path?: string, scriptPath = script) {
  const r = spawnSync('bash', [scriptPath, sub], { env: env(extra, path), encoding: 'utf8' })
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

describe('a test never inherits the outer run', () => {
  // The suites run inside a ci-runner.yml job, so every variable that workflow sets is in their environment; a copy of
  // ci-runner.sh or ci-local.sh under test that read one (CI_PLAN_SHA, say) would test or post for the real commit.
  itRunnerYml('cleanEnv drops every variable ci-runner.yml sets', () => {
    const set = [...new Set([...runnerYml.matchAll(/^ +([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]))]
    expect(set.length).toBeGreaterThan(10)
    expect(set.filter((k) => !(RUNNER_VARS as readonly string[]).includes(k))).toEqual([])
  })
})

describe('ci-runner.sh guard: a PR never runs here, plain refs do', () => {
  it('refuses a well-formed same-repo PR, for guard and for plan, with the reason', () => {
    // A branch cut before the PR move still carries a workflow that starts the self-hosted jobs; the base's script stops them.
    for (const sub of ['guard', 'plan']) {
      const r = run(sub, prEnv)
      expect(r.code, sub).toBe(1)
      expect(r.err, sub).toMatch(/refusing: a pull request runs on the hosted pr-hosted job \(ci-runner\.yml\)/)
      expect(r.err, sub).toMatch(/cut the branch from the current base/)
    }
  })

  it('refuses every other PR too: a fork, a draft, a bad number or sha', () => {
    for (const extra of [
      { PR_HEAD_REPO: 'someone/talos-app' },
      { PR_HEAD_REPO: '' },
      { PR_DRAFT: 'true' },
      { PR_NUMBER: '12; id' },
      { PR_NUMBER: '' },
      { PR_HEAD_SHA: 'abc123' },
      { GITHUB_REPOSITORY: '' },
    ]) {
      expect(run('guard', { ...prEnv, ...extra }).code, JSON.stringify(extra)).toBe(1)
    }
  })

  it('refuses a dispatch ref that could be an option or a command', () => {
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
      const r = run('guard', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: ref })
      expect(r.code, JSON.stringify(ref)).toBe(1)
    }
  })
})

describe('ci-runner.sh guard: the nightly schedule tests main, as a full sha', () => {
  const nightly = {
    GITHUB_EVENT_NAME: 'schedule',
    GITHUB_REPOSITORY: 'owner/talos-app',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: SHA,
  }
  it('refuses another ref, a short or odd sha, and no repository', () => {
    expect(run('guard', { ...nightly, GITHUB_REF: 'refs/heads/feat/x' }).code).toBe(1)
    expect(run('guard', { ...nightly, GITHUB_SHA: SHA.slice(0, 7) }).code).toBe(1)
    expect(run('guard', { ...nightly, GITHUB_SHA: `${SHA.slice(1)};` }).code).toBe(1)
    expect(run('guard', { ...nightly, GITHUB_REPOSITORY: '' }).code).toBe(1)
  })
})

describe('ci-runner.sh guard: a push is tested only when it made refs/heads/main', () => {
  const push = {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REPOSITORY: 'owner/talos-app',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_SHA: SHA,
  }
  it('refuses any other ref, a tag called main, and a missing ref, with the reason', () => {
    for (const ref of [
      'refs/heads/feat/x',
      'refs/heads/main2',
      'refs/heads/main/x',
      'refs/tags/main',
      'main',
      'refs/pull/12/merge',
      '',
    ]) {
      const r = run('guard', { ...push, GITHUB_REF: ref })
      expect(r.code, JSON.stringify(ref)).toBe(1)
      expect(r.err, JSON.stringify(ref)).toContain('only refs/heads/main')
    }
  })
})

describe('ci-runner.sh run: the call into ci-local.sh', () => {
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
    return { T, clone, copy, fakeLocal, b, real, calls: join(T, 'calls') }
  }
  const home = () => scratch()

  it('refuses to start ci-local.sh when the bun on PATH is not the pin and the cache has no copy of it', () => {
    const s = setup()
    const r = run(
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

  it("a dispatch run calls it with --ref, with the runner's settings, its scratch under the cache", () => {
    const s = setup()
    const h = home()
    const r = run(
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

  it('the nightly run tests the sha main had when it started, with --full, so nothing is skipped', () => {
    const s = setup()
    const r = run(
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

  it('a push to another branch never reaches ci-local.sh', () => {
    const s = setup()
    const r = run(
      'run',
      {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REPOSITORY: 'owner/talos-app',
        GITHUB_REF: 'refs/heads/feat/x',
        GITHUB_SHA: s.real,
        GH_TOKEN: 't',
        HOME: home(),
        CALLS: s.calls,
        CI_LOCAL_SCRIPT: s.fakeLocal,
      },
      s.b,
      s.copy,
    )
    expect(r.code).toBe(1)
    expect(r.err).toContain("a push to 'refs/heads/feat/x', only refs/heads/main is tested on push or schedule") // the push rule, not the unknown-event fallback
    expect(existsSync(s.calls)).toBe(false)
  })

  it('a fork never reaches ci-local.sh', () => {
    const s = setup()
    const r = run(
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

  it('without a token it stops: statuses could not be posted, and a green with no statuses would mislead', () => {
    const s = setup()
    const r = run(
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

describe("ci-runner.sh sweep: a status this run left pending is closed, nobody else's is touched", () => {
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

  it("posts error for a local-ci status that is pending and carries this run's link, and for nothing else", () => {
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
    const r = run('sweep', envFor(g.T), g.b)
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

  const jq = spawnSync('jq', ['--version']).status === 0
})

describe("ci-runner.sh logs: a red run uploads its own commit's logs, not the whole cache", () => {
  const setup = (sha: string | null) => {
    const T = scratch()
    const logs = join(T, 'cache/logs')
    mkdirSync(logs, { recursive: true })
    for (const f of [
      'aaaaaaa-check.log',
      'aaaaaaa-setup.log',
      'aaaaaaa-check.log.step_vitest',
      'aaaaaaa-check.notrun',
      'bbbbbbb-check.log',
      'bbbbbbb-check.notrun',
    ])
      writeFileSync(join(logs, f), f)
    writeFileSync(join(logs, 'timings.tsv'), 'row\n')
    if (sha !== null) writeFileSync(join(T, 'sha'), `${sha}\n`)
    const out = join(T, 'out')
    return { out, e: { HOME: T, TALOS_CI_CACHE: join(T, 'cache'), CI_SHA_FILE: join(T, 'sha'), CI_LOGS_OUT: out } }
  }
  const files = (d: string) => (existsSync(d) ? readdirSync(d).sort() : [])

  it("copies only this sha's <short>-*.log, <short>-*.log.* and <short>-*.notrun files, and timings.tsv", () => {
    const { out, e } = setup(SHA)
    const r = run('logs', e)
    expect(r.code, r.err).toBe(0)
    expect(files(out)).toEqual([
      'aaaaaaa-check.log',
      'aaaaaaa-check.log.step_vitest',
      'aaaaaaa-check.notrun', // the NOT RUN lines a report reads travel with the logs
      'aaaaaaa-setup.log',
      'timings.tsv',
    ])
  })
})

describe('ci-runner.sh verdict: the last verdict on main, and why newer commits have none', () => {
  const ok = (c: string) => `local-ci/${c}\tsuccess\tpassed on ci-runner in 40s`
  const five = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is cut: ad-hoc live runs, docs/CI-LOCAL.md
  const allPassed = five.map(ok)
  const classify = (lines: string[]) =>
    sh(`ci_classify <<'X'\n${lines.join('\n')}\nX`)
      .out.replace(/\n$/, '')
      .split('\t')

  describe('the grading of one commit (ci_classify)', () => {
    it('all five contexts, each "passed on ...", is green', () => {
      expect(classify(allPassed)[0]).toBe('green')
    })
    describe('local-ci/nyx: required when the run posted it, never when it did not', () => {
      const skipped = (c: string) => `local-ci/${c}\tsuccess\tskipped: no ${c} inputs changed since abc1234`
      const nyxOnly = (nyx: string) => [...five.map(skipped), nyx]
      it('a Nyx-only plan (the five skipped as unaffected) with nyx red is red', () => {
        expect(classify(nyxOnly('local-ci/nyx\tfailure\tfailed on ci-runner'))[0]).toBe('red')
        expect(classify(nyxOnly('local-ci/nyx\tpending\trunning'))[0]).toBe('pending')
        expect(classify(nyxOnly('local-ci/nyx\terror\tcancelled'))[0]).toBe('interrupted')
      })
    })
    it('a cancelled run\'s "not tested:" error is no verdict, never red or green; a real failure beside it is still red', () => {
      const cancelled = five.map(
        (c) => `local-ci/${c}\terror\tnot tested: run cancelled before this job reported (on ci-runner); re-run`,
      )
      expect(classify(cancelled)[0]).not.toMatch(/^(red|green)$/)
      const half = allPassed.map((l, i) => (i < 3 ? l : (cancelled[i] as string)))
      expect(classify(half)[0]).not.toMatch(/^(red|green)$/)
      const red = [`local-ci/check\tfailure\tfailed on ci-runner`, ...cancelled.slice(1)]
      expect(classify(red)[0]).toBe('red')
    })

    it('a missing context is never green: a stubbed job or a shortened JOBS list leaves one out', () => {
      for (const gone of five) {
        const r = classify(allPassed.filter((l) => !l.startsWith(`local-ci/${gone}\t`)))
        expect(r[0], gone).toBe('partial')
        expect(r[1], gone).toContain(gone)
      }
      expect(classify(allPassed.slice(0, 3))[0]).toBe('partial') // JOBS cut to three
    })
    it('a skipped job is never green, whatever the reason it gives', () => {
      for (const why of [
        'skipped (no desktop changes)',
        'skipped (swift is not installed)',
        'passed',
        'skipped (passed on a rumour)',
        '',
      ]) {
        const r = classify([...allPassed.slice(0, 3), `local-ci/desktop\tsuccess\t${why}`, ok('mobile')])
        expect(r[0], why).toBe('skipped')
        expect(r[1], why).toContain('desktop')
      }
    })
    it('that skip is read only as exactly those words, and never for check, the job that always runs', () => {
      const withDesktop = (d: string) => [...allPassed.slice(0, 3), `local-ci/desktop\tsuccess\t${d}`, ok('mobile')]
      for (const d of [
        'skipped: no affected files.',
        'skipped: no affected files, passed on ci-runner',
        'Skipped: no affected files',
        'skipped (no affected files)',
        ' skipped: no affected files',
      ]) {
        expect(classify(withDesktop(d))[0], d).toBe('skipped')
      }
      const checkSkipped = allPassed.map((l) =>
        l.startsWith('local-ci/check\t') ? 'local-ci/check\tsuccess\tskipped: no affected files' : l,
      )
      expect(classify(checkSkipped)[0]).toBe('skipped')
      expect(classify(checkSkipped)[1]).toContain('check')
    })
    it('a skip does not hide a failure, a pending job or a missing context', () => {
      const skip = (c: string) => `local-ci/${c}\tsuccess\tskipped: no affected files`
      const base = [...allPassed.slice(0, 2), skip('desktop'), skip('mobile')] // image is missing
      expect(classify(base)[0]).toBe('partial')
      const red = [...allPassed.slice(0, 2), 'local-ci/image\tfailure\tx', skip('desktop'), skip('mobile')]
      expect(classify(red)[0]).toBe('red')
      const pend = [...allPassed.slice(0, 2), 'local-ci/image\tpending\tx', skip('desktop'), skip('mobile')]
      expect(classify(pend)[0]).toBe('pending')
    })
    it('pending, failed and errored contexts are not green, and each is named', () => {
      const swap = (c: string, state: string, d = 'x') =>
        allPassed.map((l) => (l.startsWith(`local-ci/${c}\t`) ? `local-ci/${c}\t${state}\t${d}` : l))
      expect(classify(swap('image', 'pending'))).toEqual(['pending', 'still pending: image'])
      // a job already in error is named while others are unfinished, or never reported
      const err = swap('image', 'error', 'not tested: failed there')
      expect(
        classify([...err.filter((r) => !r.startsWith('local-ci/mod\t')), 'local-ci/mod\tpending\trunning']),
      ).toEqual(['pending', 'still pending: mod; error state: image'])
      expect(classify(err.filter((r) => !r.startsWith('local-ci/mod\t')))).toEqual([
        'partial',
        'never reported: mod; error state: image',
      ])
      expect(classify(swap('mod', 'failure'))[0]).toBe('red')
      expect(classify(swap('mod', 'failure'))[1]).toContain('failed: mod')
      expect(classify(swap('mod', 'error'))[0]).toBe('interrupted')
      expect(classify(swap('mod', 'brand-new-state'))[0]).toBe('interrupted') // an unknown value degrades to not-green
    })
    it('a final failure is RED even when other jobs never reported, were skipped or errored; nothing hides it', () => {
      const failMod = allPassed.map((l) => (l.startsWith('local-ci/mod\t') ? 'local-ci/mod\tfailure\tx' : l))
      const noMobile = failMod.filter((l) => !l.startsWith('local-ci/mobile\t'))
      const r1 = classify(noMobile)
      expect(r1[0]).toBe('red')
      expect(r1[1]).toContain('failed: mod')
      expect(r1[1]).toContain('never reported: mobile')
      const skippedToo = failMod.map((l) =>
        l.startsWith('local-ci/desktop\t') ? 'local-ci/desktop\tsuccess\tskipped (x)' : l,
      )
      expect(classify(skippedToo)[0]).toBe('red')
      expect(classify(skippedToo)[1]).toContain('skipped: desktop')
      const errToo = failMod.map((l) => (l.startsWith('local-ci/image\t') ? 'local-ci/image\terror\tx' : l))
      expect(classify(errToo)[0]).toBe('red')
      expect(classify(errToo)[1]).toContain('error state: image')
    })
    it('other contexts are ignored, and the first of a repeated context (the newest) wins', () => {
      expect(classify(['ci/other\tfailure\tx', ...allPassed])[0]).toBe('green')
      expect(classify(['local-ci/mod\tfailure\tnew', ...allPassed])[0]).toBe('red')
      expect(classify([...allPassed, 'local-ci/mod\tfailure\told'])[0]).toBe('green')
    })
    it('hostile description text is data: it cannot turn a skip into a pass', () => {
      const r = classify([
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
    const go = (args: string[] = []) => {
      const r = spawnSync('bash', [script, 'verdict', ...args], {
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
  const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map(c)

  it('reads every status of a commit: local-ci rows past the first 30, and past the first 100, still count', () => {
    // 110 other rows come first, so the five local-ci rows sit after row 100: only a --paginate read sees them
    const noise = Array.from({ length: 110 }, (_, i) => `ci/other-${i}\tsuccess\tok`)
    const w = world([A], { [A]: [...noise, ...allPassed] })
    const r = w.go()
    expect(r.code).toBe(0)
    expect(r.out).toContain('last verdict: aaaaaaa GREEN')
    expect(r.calls).toContain('per_page=100')
  })

  it('a red verdict is printed as red with the failed job named, exit 1; it is a verdict, so older commits are not read', () => {
    const w = world([A, B], {
      [A]: allPassed.map((l) =>
        l.replace(
          'local-ci/image\tsuccess\tpassed on ci-runner in 40s',
          'local-ci/image\tfailure\tfailed on ci-runner',
        ),
      ),
      [B]: allPassed,
    })
    const r = w.go()
    expect(r.code).toBe(1)
    expect(r.out).toContain('last verdict: aaaaaaa RED (failed: image')
    expect(r.out).toContain('newer commits with no verdict: none')
    expect(r.calls).not.toContain(B)
  })

  it('no verdict anywhere in the window is exit 2 and says so; it never prints green', () => {
    const w = world([A, B], { [A]: [], [B]: allPassed.slice(0, 4) })
    const r = w.go()
    expect(r.code).toBe(2)
    expect(r.out).toContain('last verdict: none in the last 100 (or all there are) commits')
    expect(r.out).not.toMatch(/GREEN|RED/)
    expect(r.out).toContain('never reported: mobile')
  })

  it('when GitHub cannot be read it says that, on stderr with exit 2, and prints no verdict line at all', () => {
    const noCommits = world([], {}).go()
    expect(noCommits.code).toBe(2)
    expect(noCommits.err).toContain('GitHub was not read')
    expect(noCommits.out).toBe('')
    const noStatus = world([A, B], { [B]: allPassed }).go() // A's status read fails (a 404 or a network error), B is green
    expect(noStatus.code).toBe(2)
    expect(noStatus.err).toContain('statuses of aaaaaaa')
    expect(noStatus.out).not.toMatch(/GREEN/)
  })
})

describe('the workflows', () => {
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

  itRunnerYml(
    'ci-runner.yml triggers: dispatch with a ref, the four PR events, a push to main and two schedules (the nightly, the hostile one), nothing else',
    () => {
      const on = block(runnerYml, 'on')
      expect(on).toMatch(/workflow_dispatch:\s+inputs:\s+ref:/)
      expect(on).toMatch(/jobs:\s+description:/) // optional: one job for a quick look; it reaches the script as INPUT_JOBS, env only
      expect(runnerYml).toMatch(/INPUT_JOBS: \$\{\{ inputs\.jobs \}\}/)
      expect(on).toMatch(/pull_request:\s+types: \[opened, synchronize, reopened, ready_for_review\]/)
      expect(on).toMatch(/\n {2}push:\n {4}branches: \[main\]\n/)
      expect(on).toMatch(/\n {2}schedule:\n {4}- cron: "17 9 \* \* \*"/) // once a day, 09:17 UTC
      expect(on).toMatch(/\n {4}- cron: "43 11 \* \* \*"/) // the hostile nightly (scripts/ci-hostile.test.ts)
      expect(on.match(/- cron:/g)).toHaveLength(2)
      expect(on).not.toMatch(/pull_request_target|workflow_run|tags:|branches-ignore|paths/)
      expect([...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1])).toEqual([
        'workflow_dispatch',
        'pull_request',
        'push',
        'schedule',
      ])
    },
  )

  itRunnerYml(
    'main is one run at a time and a push never cancels the running one; PRs and dispatches still cancel',
    () => {
      const c = block(runnerYml, 'concurrency')
      // Pushes share one fixed group, apart from the PR groups and the dispatch groups.
      expect(c).toMatch(/github\.event_name == 'push' && 'main'/)
      // Evaluate the two expressions as GitHub would (its && and || return an operand, as JavaScript's do; == is JavaScript's ===).
      const evalExpr = (key: string, github: object, inputs: object) => {
        const raw = new RegExp(`${key}: (.*)$`, 'm').exec(c)?.[1] as string
        const body = (/\$\{\{ (.*) \}\}/.exec(raw)?.[1] ?? raw).replace(/ == /g, ' === ').replace(/ != /g, ' !== ')
        const format = (f: string, ...a: unknown[]) => f.replace(/\{(\d)\}/g, (_, i) => String(a[Number(i)]))
        return new Function('github', 'inputs', 'format', `return (${body})`)(github, inputs, format)
      }
      const group = (event_name: string, extra: object = {}, inputs: object = {}) =>
        evalExpr('group', { event_name, ...extra }, inputs).replace(/^/, 'ci-runner-')
      const cancel = (event_name: string) => evalExpr('cancel-in-progress', { event_name }, {})
      const pr = (n: number) => ({ event: { pull_request: { number: n } } })
      const gPush = group('push')
      // Every push is in the same group, whatever it carries: another sha, another pusher, a tag-looking ref.
      expect(gPush).toBe(group('push', { sha: 'b'.repeat(40), ref: 'refs/heads/main', actor: 'someone-else' }))
      expect(gPush).toBe(group('push', { sha: 'c'.repeat(40), event: { before: 'd'.repeat(40) } }))
      expect(gPush).not.toBe(group('pull_request', pr(7)))
      expect(gPush).not.toBe(group('workflow_dispatch', {}, { ref: 'main', jobs: '' }))
      expect(group('pull_request', pr(7))).not.toBe(group('pull_request', pr(8)))
      expect(cancel('push')).toBe(false)
      expect(cancel('pull_request')).toBe(true)
      expect(cancel('workflow_dispatch')).toBe(true)
      // The nightly has its own group and is never cancelled: it can't replace a pending push run, and no push replaces it.
      const nightly = { event: { schedule: '17 9 * * *' } }
      expect(group('schedule', nightly)).toBe('ci-runner-nightly')
      expect(group('schedule', nightly)).not.toBe(gPush)
      expect(group('schedule', nightly)).not.toBe(group('workflow_dispatch', {}, { ref: 'main', jobs: '' }))
      expect(cancel('schedule')).toBe(false)
      expect(c).not.toMatch(/cancel-in-progress: true/)
    },
  )

  itRunnerYml(
    'pin (unchanged by the push trigger): a push checks out and tests the pushed commit itself: the checkout falls back to github.sha, and the sha reaches the script as GITHUB_SHA',
    () => {
      const co = runnerYml.split('\n      - ').find((x) => x.includes('actions/checkout')) as string
      expect(co).toMatch(/ref: \$\{\{ github\.event\.pull_request\.base\.sha \|\| github\.sha \}\}/)
      // The Bootstrap step only ever touches a pull_request run, so a push can't be moved off its own commit by it.
      const boot = runnerYml.split('\n      - ').find((x) => x.includes('Bootstrap')) as string
      expect(boot).toContain("github.event_name == 'pull_request'")
      // The run step has no override of the sha or ref.
      expect(runnerYml).not.toMatch(/GITHUB_SHA:|GITHUB_REF:/)
    },
  )

  itRunnerYml(
    'pin (unchanged by the push trigger): the job is not skipped for a push, and the runner scripts still guard it',
    () => {
      // The fork-skipping `if` only narrows pull_request, so it lets a push through; the guard step then runs for every event.
      expect(runnerYml).toMatch(/if: github\.event_name != 'pull_request' # /)
      expect(runnerYml).toContain('scripts/ci-runner.sh guard')
    },
  )

  itRunnerYml('one run per PR: a new push cancels the old one', () => {
    const c = block(runnerYml, 'concurrency')
    expect(c).toMatch(/group: ci-runner-.*github\.event\.pull_request\.number/)
    expect(c).toMatch(
      /cancel-in-progress: \$\{\{ github\.event_name != 'push' && github\.event_name != 'schedule' && !inputs\.hostile && inputs\.nightly != 'nightly' && inputs\.nightly != 'hostile' \}\}/,
    )
  })

  itRunnerYml(
    'a one-job dispatch of a ref does not cancel the full run of it: the job list is part of the group',
    () => {
      const c = block(runnerYml, 'concurrency')
      expect(c).toMatch(/format\('ref-\{0\}-\{1\}', inputs\.ref, inputs\.jobs\)/)
    },
  )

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

  itRunnerYml('with every repository variable unset only plan, ci and close run: the remote jobs are skipped', () => {
    const j = jobs()
    for (const m of ['delphi', 'cyclops']) {
      expect(j[m]?.needs, m).toBe('plan')
      expect(String(j[m]?.if), m).toMatch(new RegExp(`^needs\\.plan\\.outputs\\.${m} != ''`))
    }
    // the Linux and Windows lanes are gone: no job of theirs exists to be skipped or run
    for (const gone of ['titan-shard', 'titan', 'check-titan', 'linux-titan', 'hestia', 'browser-e2e', 'browser-titan'])
      expect(j[gone], gone).toBeUndefined()
    // and plan's outputs come only from those variables (ci-runner-machines.test.ts: all off gives empty lists)
    expect(JSON.stringify((j.plan as { env: unknown }).env)).toMatch(/vars\.CI_DELPHI.*vars\.CI_CYCLOPS/)
    // Lemnos is told the planned commit and the parts to fold in. Only with a part elsewhere do its statuses link to the attempt
    // and read the attempt's answers; with every switch off its link is the run's, as before, and nothing extra is read.
    const ciEnv = (j.ci as { env: Record<string, string> }).env
    expect(ciEnv.CI_PLAN_SHA).toBe('${{ needs.plan.outputs.sha }}')
    expect(ciEnv.CI_REMOTE_PARTS).toBe('${{ needs.plan.outputs.remote_parts }}')
    // no job is handed to another machine any more: no remote jobs, no fallback
    expect(ciEnv.CI_REMOTE_JOBS).toBeUndefined()
    expect(ciEnv.CI_FALLBACK).toBeUndefined()
    const parts = "(needs.plan.outputs.delphi != '' || needs.plan.outputs.cyclops != '')"
    expect(ciEnv.CI_ATTEMPT_URL.startsWith(`\${{ ${parts} && format(`)).toBe(true)
    expect(
      ciEnv.CI_ATTEMPT_URL.endsWith(
        "/attempts/{3}#', github.server_url, github.repository, github.run_id, github.run_attempt) || '' }}",
      ),
    ).toBe(true)
    expect(ciEnv.CI_STATUS_URL.startsWith(`\${{ ${parts} && format(`)).toBe(true)
    expect(
      ciEnv.CI_STATUS_URL.endsWith(
        "|| format('{0}/{1}/actions/runs/{2}', github.server_url, github.repository, github.run_id) }}",
      ),
    ).toBe(true)
    // close runs only when a remote job was planned, and never after a cancel
    const closeIf = String((j.close as { if: string }).if)
    expect(closeIf).toContain('!cancelled()')
    expect(closeIf).toContain("needs.plan.outputs.delphi != '' || needs.plan.outputs.cyclops != ''")
    // a base older than plan plans nothing (and so the bootstrap PR still runs)
    const planStep = (j.plan as { steps: { id?: string; run: string }[] }).steps.find((st) => st.id === 'plan')
      ?.run as string
    expect(planStep).toContain("grep -q '^  plan) ci_plan' scripts/ci-runner.sh")
  })

  itRunnerYml(
    'a plan that failed never leaves a commit without a verdict: ci then runs as today; the remote jobs and close do not',
    () => {
      const j = jobs()
      // ci: whatever plan's result (success, failure), unless the run is cancelled, and never for a pull request (a PR runs
      // the hosted pr-hosted job instead, which holds the fork and draft gate)
      expect(String((j.ci as { if: string }).if)).toBe("${{ !cancelled() && github.event_name != 'pull_request' }}")
      expect((j['pr-hosted'] as { if: unknown }).if).toBe(false) // switched off: hosted minutes ran out 2026-12-05
      // with no plan outputs its split inputs are empty: today's run (no --sha, the event's own commit)
      expect((j.ci as { env: Record<string, string> }).env.CI_PLAN_SHA).toBe('${{ needs.plan.outputs.sha }}')
      // the remote jobs and close keep the implicit success(): they need a plan that worked
      for (const m of ['delphi', 'cyclops']) expect(String((j[m] as { if: string }).if), m).not.toContain('cancelled()')
      expect(String((j.close as { if: string }).if)).toContain("needs.plan.result == 'success'")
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

  itRunnerYml(
    "shard tools: plan reads each part machine's advertised tools and hands every machine that deals shards the same list",
    () => {
      const j = jobs()
      const plan = j.plan as { env: Record<string, string>; outputs: Record<string, string> }
      expect(plan.env.CI_TOOLS_DELPHI).toBe('${{ vars.CI_TOOLS_DELPHI }}')
      expect(plan.env.CI_TOOLS_CYCLOPS).toBe('${{ vars.CI_TOOLS_CYCLOPS }}')
      expect(plan.outputs.shard_tools).toBe('${{ steps.plan.outputs.shard_tools }}')
      for (const m of ['ci', 'delphi', 'cyclops'])
        expect((j[m] as { env: Record<string, string> }).env.CI_SHARD_TOOLS, m).toBe(
          '${{ needs.plan.outputs.shard_tools }}',
        )
    },
  )

  itRunnerYml(
    'Mac only (2026-12-21): every job of the run is on a Mac runner (the one hosted job is off), and nothing waits for a Linux lane',
    () => {
      const j = jobs() as unknown as Record<string, { 'runs-on'?: string[] | string; if?: unknown }>
      for (const [name, job] of Object.entries(j)) {
        if (name === 'pr-hosted') {
          expect(job.if, name).toBe(false)
          continue
        }
        expect(job['runs-on'], name).toContain('macOS')
        expect(job['runs-on'], name).not.toContain('Linux')
      }
      // no Titan or Hestia variable, output, or label is left in the workflow
      expect(runnerYml).not.toMatch(/CI_TITAN_|CI_HESTIA|titan_|check_titan|linux_titan|talos-ci-linux|talos-ci-report/)
      expect(runnerYml).not.toMatch(/ci-pair\.sh|ci-runner\.sh (fallback|lane-offline|check-shadow)/)
      // plan hands on exactly what the Mac lanes use
      const planOut = (j.plan as unknown as { outputs: Record<string, string> }).outputs
      expect(Object.keys(planOut).sort()).toEqual(['cyclops', 'delphi', 'lanes', 'remote_parts', 'sha', 'shard_tools'])
      for (const o of Object.keys(planOut)) expect(planOut[o], o).toBe(`\${{ steps.plan.outputs.${o} }}`)
      // the run step still comes first after the dispatch guard and yield; its limit leaves room for the sweep after it
      const ci = j.ci as unknown as { steps: { run?: string }[] }
      expect(ci.steps.some((st) => st.run === 'exec bash scripts/ci-runner.sh run')).toBe(true)
    },
  )

  itRunnerYml(
    "nightly-verdict still runs for the Mac lanes: it needs plan and ci only, and fires on plan's lanes output (not on any Linux job)",
    () => {
      const j = jobs() as unknown as Record<string, { needs?: string[]; if?: string; 'runs-on'?: string[] }>
      const v = j['nightly-verdict'] as { needs?: string[]; if?: string; 'runs-on'?: string[] }
      expect(v.needs).toEqual(['plan', 'ci'])
      expect(v.if).toBe("${{ !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.lanes != '' }}")
      expect(v['runs-on']).toContain('macOS')
      // lanes is set by plan for the nightly with CI_NIGHTLY_LANES=on (ci-runner-machines.test.ts), and the verdict judges the Mac lanes
      expect(readFileSync(join(here, 'ci-runner/main-queue.sh'), 'utf8')).toContain(
        'for lane in check mobile desktop; do',
      )
    },
  )

  itRunnerYml(
    'a scheduled run yields in a step of its own before the run step, so the yield never uses up the run step’s time',
    () => {
      const ci = jobs().ci as { steps: { name?: string; run?: string; if?: string; 'continue-on-error'?: boolean }[] }
      const y = ci.steps.findIndex((st) => st.run === 'bash scripts/ci-runner.sh schedule-yield')
      const runAt = ci.steps.findIndex((st) => st.run === 'exec bash scripts/ci-runner.sh run')
      expect(y).toBeGreaterThan(-1)
      expect(y).toBeLessThan(runAt)
      expect(ci.steps[y]?.['continue-on-error']).toBe(true) // no decision kept: the run step decides
      const cond = String(ci.steps[y]?.if)
      expect(cond).toContain("github.event_name == 'schedule'")
      expect(cond).toContain("inputs.nightly == 'nightly'")
      expect(cond).toContain("inputs.nightly == 'hostile'")
      expect(cond).toContain("steps.dispatch.outputs.superseded != 'true'")
      const mins = (st: unknown) => Number((st as { 'timeout-minutes': number })['timeout-minutes'])
      expect(mins(ci.steps[y])).toBeGreaterThan(5400 / 60) // the cap CI_SCHEDULE_YIELD_MAX_S is 90 minutes
      expect(mins(jobs().ci)).toBeGreaterThan(mins(ci.steps[y]) + mins(ci.steps[runAt]))
    },
  )

  itRunnerYml(
    'a run that stood aside ends at once: ci says so, green has nothing to move, close cancels every remote job',
    () => {
      const j = jobs()
      expect((j.ci as { outputs: Record<string, string> }).outputs.superseded).toBe(
        '${{ steps.settled.outputs.superseded }}',
      )
      // the push's own time, for the settle step (a push only)
      expect((j.ci as Job).env?.CI_PUSHED_AT).toBe(
        "${{ github.event_name == 'push' && github.event.repository.pushed_at || '' }}",
      )
      expect(String((j.green as { if: string }).if)).toContain("needs.ci.outputs.superseded != 'true'")
      expect((j.green as { needs: string[] }).needs).toContain('ci')
      const step = (j.close as { steps: { name: string; env: Record<string, string> }[] }).steps.find(
        (step) => step.name === 'Cancel the run once nothing still queued is needed',
      )
      expect(step?.env.SUPERSEDED).toBe('${{ needs.ci.outputs.superseded }}')
      expect(String((j.close as { if: string }).if)).toContain('!cancelled()') // a skipped green does not stop it
    },
  )

  type Step = {
    name?: string
    run?: string
    if?: string
    env?: Record<string, string>
    uses?: string
    with?: Record<string, unknown>
  }
  type Job = { name?: string; env?: Record<string, string>; steps: Step[]; strategy?: unknown; uses?: string }

  // Browser tests are cut (owner, 2026-12-11): ad-hoc live runs instead. The workflow must carry no browser job, part, wait, plan
  // output or input, and the ci job's limit must still cover every step that can run in it.
  itRunnerYml(
    'no browser job, part, wait, output or input is left in the workflow; the ci job outlasts its steps',
    () => {
      const y = jobs() as unknown as Record<string, Job>
      expect(Object.keys(y).filter((k) => /browser|e2e/.test(k))).toEqual([])
      expect(runnerYml).not.toMatch(
        /browser[-_]titan|browser[-_]e2e|CI_BROWSER|CI_TITAN_BROWSER|e2e[-_]shadow|redispatch|browser-wait|e2e_wait/,
      )
      expect(runnerYml).not.toMatch(/\bbrowser\b/i)
      const ci = y.ci as Job
      const mins = (x: unknown) => Number((x as { 'timeout-minutes': number })['timeout-minutes'])
      const all = ci.steps.reduce((n, st) => n + (mins(st) || 0), 0)
      expect(mins(ci)).toBeGreaterThanOrEqual(all)
    },
  )

  // A part queued for a lock on its own machine (docs/CI-MACHINES.md, "A part queued for a lock") may wait CI_PART_LOCK_WAIT_MAX
  // and then still run: GitHub must not stop the part first (Lemnos would see "gone", and the stuck path would never fire), and
  // Lemnos's own run step must outlast the cap, the answer wait and a take-back of check here.
  itRunnerYml(
    'every part’s run step and job outlast the lock-wait cap plus its own run, and Lemnos’s run step outlasts the cap, the wait and a take-back',
    () => {
      const cap =
        Number(/CI_PART_LOCK_WAIT_MAX:-(\d+)/.exec(readFileSync(join(here, 'ci-local/jobs-check.sh'), 'utf8'))?.[1]) /
        60
      expect(cap).toBeGreaterThan(0)
      const mins = (x: unknown) => Number((x as { 'timeout-minutes': number })['timeout-minutes'])
      const j = jobs() as unknown as Record<string, Job>
      const runStep = (job: Job) => job.steps.find((st) => st.run === 'exec bash scripts/ci-runner.sh run') as Step
      // the run each part was allowed before the queue counted (minutes): what it needs once it has the lock
      const own: Record<string, number> = { delphi: 50, cyclops: 50 }
      const ci = j.ci as Job
      for (const [name, run] of Object.entries(own)) {
        const part = j[name] as Job
        expect(mins(runStep(part)), `${name} run step`).toBeGreaterThanOrEqual(cap + run)
        expect(mins(part), `${name} job`).toBeGreaterThan(mins(runStep(part)))
        expect(
          ci.steps.filter((st) => /ci-pair\.sh/.test(st.run ?? '')),
          `${name} pairs`,
        ).toEqual([])
      }
      // Lemnos: its own time before the fold (setup, its slot, its other jobs: 20 min), then the part queued for the whole cap, the
      // wait after it (30 min), then the part taken back here (25 min)
      const PRE_FOLD = 20
      const SLACK = 10 // for the poll, the post and a slow take-back
      expect(mins(runStep(ci))).toBeGreaterThanOrEqual(PRE_FOLD + cap + 30 + 25 + SLACK)
      expect(mins(ci)).toBeGreaterThanOrEqual(ci.steps.reduce((n, st) => n + (mins(st) || 0), 0))
    },
  )

  const hasJq = spawnSync('jq', ['--version']).status === 0
  ;(hasRunnerYml && hasJq ? it : it.skip)(
    'close: cancels the run when Lemnos is done and a remote job is still queued; waits for one working; never fails',
    () => {
      const j = jobs()
      const step = (j.close as { steps: { name: string; run: string }[] }).steps.find(
        (step) => step.name === 'Cancel the run once nothing still queued is needed',
      )?.run as string
      const T = scratch()
      // A fake gh that runs the step's own --jq over a jobs JSON: the name filter is the real one
      const b = bin({
        gh: `if [ "$1 $2" = "api -X" ]; then echo "$*" >> "${T}/posts"; [ -f "${T}/postfail" ] && exit 1; exit 0; fi
n=$(cat "${T}/n" 2>/dev/null || echo 0); echo $((n + 1)) > "${T}/n"
[ -f "${T}/fail" ] && exit 1
f="${T}/jobs.$n.json"; [ -f "$f" ] || f="${T}/jobs.json"
q=""; while [ $# -gt 0 ]; do [ "$1" = --jq ] && q="$2"; shift; done
jq -r "$q" "$f"`,
      })
      const runs = (list: [string, string][]) =>
        JSON.stringify({ jobs: list.map(([name, status]) => ({ name, status })) })
      const close = (files: Record<string, string>, flags: string[] = [], extra: Record<string, string> = {}) => {
        for (const f of ['n', 'posts', 'fail', 'postfail', 'jobs.json', 'jobs.0.json'])
          rmSync(join(T, f), { force: true })
        for (const [f, text] of Object.entries(files)) writeFileSync(join(T, f), text)
        for (const f of flags) writeFileSync(join(T, f), '')
        const r = spawnSync('bash', ['-eo', 'pipefail', '-c', step], {
          encoding: 'utf8',
          env: env({ REPO: 'owner/talos-app', RUN_ID: '9', CLOSE_POLL: '0', GH_TOKEN: 't', ...extra }, b),
        })
        const posts = existsSync(join(T, 'posts')) ? readFileSync(join(T, 'posts'), 'utf8') : ''
        return { code: r.status, out: r.stdout + r.stderr, posts }
      }
      // plan, ci and close themselves are never waited for or counted
      const lemnos: [string, string][] = [
        ['plan', 'completed'],
        ['local-ci on ci-runner', 'in_progress'],
        ['close', 'in_progress'],
      ]
      expect(close({ 'jobs.json': runs([...lemnos, ['delphi', 'completed'], ['cyclops', 'completed']]) }).posts).toBe(
        '',
      )
      for (const st of ['queued', 'waiting', 'pending', 'requested']) {
        const q = close({ 'jobs.json': runs([...lemnos, ['delphi', st], ['cyclops', 'completed']]) })
        expect(q.code, st).toBe(0)
        expect(q.posts, st).toContain('repos/owner/talos-app/actions/runs/9/cancel')
      }
      // one working: wait, then decide on what it became
      expect(
        close({ 'jobs.0.json': runs([['cyclops', 'in_progress']]), 'jobs.json': runs([['cyclops', 'completed']]) })
          .posts,
      ).toBe('')
      // the jobs cannot be read, or the cancel fails: close does not fail
      // Lemnos stood aside for a newer push (settle): the whole run is cancelled at once, a remote job still working included, and the
      // jobs are not even read: waiting for them held main's concurrency group up to 40 minutes and the cap never came
      const gone = close(
        { 'jobs.json': runs([...lemnos, ['delphi', 'in_progress'], ['cyclops', 'in_progress']]) },
        [],
        {
          SUPERSEDED: 'true',
        },
      )
      expect(gone.code).toBe(0)
      expect(gone.posts).toContain('repos/owner/talos-app/actions/runs/9/cancel')
      expect(existsSync(join(T, 'n'))).toBe(false)
      expect(close({ 'jobs.json': runs([['delphi', 'in_progress']]) }, ['postfail'], { SUPERSEDED: 'true' }).code).toBe(
        0,
      )
      expect(close({ 'jobs.json': runs([]) }, ['fail']).code).toBe(0)
      expect(close({ 'jobs.json': runs([['cyclops', 'queued']]) }, ['postfail']).code).toBe(0)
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

  itRunnerYml('tools are pinned as ci.yml pins them', () => {
    // both pin each by the full commit sha of a release, with its major version as a comment: the same sha in both files
    for (const action of ['actions/checkout', 'pnpm/action-setup', 'actions/setup-node', 'oven-sh/setup-bun']) {
      const pin = (yml: string) => new RegExp(`${action}@([0-9a-f]{40}) # (v\\d+)`).exec(yml)?.slice(1)
      expect(pin(runnerYml), action).toBeDefined()
      expect(pin(ciYml), action).toEqual(pin(runnerYml))
    }
    expect(runnerYml).toMatch(/node-version-file: \.nvmrc/)
  })

  it("every setup-bun step in every workflow pins the one Bun version ci-runner.sh reads (ci.yml's first bun-version)", () => {
    const pin = sh('ci_pin_bun').out.trim()
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/)
    const dir = join(root, '.github/workflows')
    let steps = 0
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
      for (const step of readFileSync(join(dir, f), 'utf8')
        .split(/\n\s*- /)
        .filter((s) => s.includes('oven-sh/setup-bun'))) {
        steps++
        expect(/bun-version: (\S+)/.exec(step)?.[1], `${f}: ${step}`).toBe(pin)
      }
    }
    expect(steps).toBeGreaterThanOrEqual(hasRunnerYml ? 6 : 2) // ci-runner.yml 4, ci.yml 1, silent-ci.yml 1
  })

  itRunnerYml('every setup step is conditional on the runner lacking the pinned version', () => {
    for (const a of ['pnpm/action-setup', 'actions/setup-node', 'oven-sh/setup-bun']) {
      const step = runnerYml.split('\n      - ').find((s) => s.includes(a)) as string
      expect(step, a).toMatch(/if: steps\.tools\.outputs\.need_\w+ == 'true'/)
    }
  })

  itRunnerYml('sizes the knobs from the machine at run time, in the workflow, not as numbers', () => {
    expect(runnerYml).toContain('scripts/ci-runner.sh size >> "$GITHUB_ENV"')
    expect(runnerYml).not.toMatch(/CI_SLOTS: *\d|CI_MAX_LOAD: *\d/)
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

  itRunnerYml(
    'the run step is exec: a cancel signals the step process, and that process must be ci-local.sh in the end',
    () => {
      const step = runnerYml.split('\n      - ').find((x) => x.includes('Run scripts/ci-local.sh')) as string
      expect(/^\s+run: (.*)$/m.exec(step)?.[1]).toBe('exec bash scripts/ci-runner.sh run')
    },
  )

  itRunnerYml(
    'and it works: a signal sent to the step process alone (as the runner does) reaches the script',
    async () => {
      const step = runnerYml.split('\n      - ').find((x) => x.includes('Run scripts/ci-local.sh')) as string
      const cmd = /^\s+run: (.*)$/m.exec(step)?.[1] as string
      const d = scratch()
      mkdirSync(join(d, 'scripts'))
      const got = join(d, 'got')
      const up = join(d, 'up')
      // Stands in for ci-runner.sh -> ci-local.sh: it traps INT as ci-local.sh does and says it was reached.
      writeFileSync(
        join(d, 'scripts/ci-runner.sh'),
        `trap 'echo INT > "${got}"; exit 130' INT\ntrap 'exit 143' TERM\n: > "${up}"\nsleep 5 & wait\n`,
      )
      // The shell the runner starts: `bash -e {0}` with the step's text in a file; here -c does the same.
      const child = spawn('/bin/bash', ['-e', '-c', cmd], { cwd: d })
      try {
        await vi.waitUntil(() => existsSync(up), { timeout: 10_000, interval: 20 })
        killPid(child.pid, 'SIGINT')
        await vi.waitUntil(() => existsSync(got), { timeout: 10_000, interval: 20 })
      } finally {
        child.kill('SIGKILL')
      }
    },
  )

  itRunnerYml('a red run uploads the folder ci-runner.sh logs fills, not the whole log cache, kept a day', () => {
    const steps = runnerYml.split('\n      - ')
    const gather = steps.find((s) => s.includes('ci-runner.sh logs')) as string
    const upload = steps.find((s) => s.includes('upload-artifact') && s.includes('name: ci-logs')) as string
    expect(gather).toMatch(/if: always\(\)/)
    expect(gather).toMatch(/CI_LOGS_OUT: \$\{\{ runner\.temp \}\}\/ci-logs/)
    expect(gather).toMatch(/CI_JOB_STATUS: \$\{\{ job\.status \}\}/)
    expect(upload).toMatch(
      /if: always\(\) && steps\.runner-disk\.outcome == 'success' && steps\.logs\.outputs\.full == 'true'/,
    )
    expect(upload).toMatch(/path: \$\{\{ runner\.temp \}\}\/ci-logs\n/)
    expect(upload).not.toContain('.cache/talos-ci')
    expect(upload).toMatch(/retention-days: 1\n/)
    expect(steps.indexOf(gather)).toBeLessThan(steps.indexOf(upload))
  })

  itRunnerYml('the cleanup step runs after a cancel, and reaps before it sweeps', () => {
    const step = runnerYml.split('\n      - ').find((s) => s.includes('Leave nothing behind')) as string
    expect(step).toMatch(/if: always\(\)/)
    expect(step.indexOf('ci-local.sh --reap')).toBeLessThan(step.indexOf('ci-runner.sh sweep'))
  })
})

describe('artifact uploads: small, kept a day, never a red job', () => {
  const wf = (
    f: string,
  ): Record<string, { if?: string; permissions?: Record<string, string>; steps: Record<string, unknown>[] }> =>
    JSON.parse(
      execFileSync(
        'bun',
        ['-e', 'console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text()).jobs))', f],
        {
          encoding: 'utf8',
        },
      ),
    )
  const uploads = (jobs: ReturnType<typeof wf>) =>
    Object.entries(jobs).flatMap(([job, j]) =>
      j.steps.filter((s) => String(s.uses).startsWith('actions/upload-artifact@')).map((s) => ({ job, s })),
    )

  itRunnerYml('ci-runner.yml: full logs only when the logs step says full; the per-test results on every run', () => {
    const jobs = wf(runnerYmlPath)
    for (const { job, s } of uploads(jobs)) {
      const name = String((s.with as Record<string, unknown>).name)
      if (name.startsWith('ci-logs'))
        expect(s.if, job).toBe(
          "always() && steps.runner-disk.outcome == 'success' && steps.logs.outputs.full == 'true'",
        )
      else {
        expect(name, job).toMatch(/^ci-tests/)
        expect(s.if, job).toBe("always() && steps.runner-disk.outcome == 'success'")
      }
    }
    for (const job of ['ci', 'delphi', 'cyclops'])
      expect(
        uploads({ [job]: jobs[job] as never }).map((u) => String((u.s.with as Record<string, unknown>).name)),
        job,
      ).toEqual([expect.stringMatching(/^ci-tests/), expect.stringMatching(/^ci-logs/)])
  })
})

// local-ci/quick (CI_PUSH_MODE=quick, docs/CI-LOCAL.md "--quick"): not one of the five. Red or pending it is red or pending main, as a
// red local-ci/* is; passed it is no verdict at all and never green.
describe('ci_classify and the quick check', () => {
  const five = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is cut: ad-hoc live runs, docs/CI-LOCAL.md
  const ok = (c: string) => `local-ci/${c}\tsuccess\tpassed on ci-runner in 40s`
  const classify = (lines: string[]) =>
    sh(`ci_classify <<'X'\n${lines.join('\n')}\nX`)
      .out.replace(/\n$/, '')
      .split('\t')
  const quick = (state: string, d = 'x') => `local-ci/quick\t${state}\t${d}`

  it('a failed quick check is red, whatever else is there (even nothing)', () => {
    expect(classify([quick('failure')])).toEqual([
      'red',
      'failed: quick; passed: none; never reported: check mod image desktop mobile',
    ])
    expect(classify([quick('failure'), ...five.map(ok)])[0]).toBe('red')
    expect(classify([quick('failure'), ...five.map(ok)])[1]).toContain('failed: quick')
    // and the five red beside a passed quick is red too
    expect(classify([quick('success', 'passed on ci-runner'), 'local-ci/check\tfailure\tx'])[0]).toBe('red')
  })
  it('a passed quick check alone is class quick: no verdict, never green', () => {
    const r = classify([quick('success', 'passed on ci-runner in 90s')])
    expect(r[0]).toBe('quick')
    expect(r[0]).not.toMatch(/^(red|green)$/)
  })
})
