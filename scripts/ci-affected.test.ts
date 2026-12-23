// scripts/ci-affected.sh: which of the five CI jobs a change can affect, and which commit it is compared with. Two layers:
//   `jobs <base> <head>`  pure git, one throwaway repo: every path class, the unknown path, renames, deletes, odd names
//   `plan <repo> <head>`  per job, the base is the last commit where THAT job passed (a fake `gh` answers the statuses)
// and, at the end, scripts/ci-local.sh itself with stub jobs: what it runs, what it posts for a job it skips, and that the
// verdict reader accepts that post. Nothing here touches a real repository, runner, cache or simulator.
// One check reads the install and kit tests for what they import, so the gate runs this file when one changes (scripts/gate.sh,
// guards_reading):
// gate-reads: scripts/root-install*.test.ts scripts/kit-tests.test.ts
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'

const here = dirname(fileURLToPath(import.meta.url))
const affected = join(here, 'ci-affected.sh')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}
// the release needs exactly these five; browser is cut (ad-hoc live runs), so no path ever selects it
const ALL = ['check', 'mod', 'image', 'desktop', 'mobile']
// check, mod and image are cheap and not named by any path rule, so they always run.
const BASE_JOBS = ['check', 'mod', 'image']
const only = (...extra: string[]) => ALL.filter((j) => [...BASE_JOBS, ...extra].includes(j))

function work() {
  const T = tmp('cia-')
  const dir = join(T, 'repo')
  mkdirSync(dir)
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
      cwd: dir,
      encoding: 'utf8',
    }).trim()
  git('init', '-q', '-b', 'main')
  const put = (files: Record<string, string | null>) => {
    for (const [p, c] of Object.entries(files)) {
      if (c === null) rmSync(join(dir, p))
      else {
        mkdirSync(dirname(join(dir, p)), { recursive: true })
        writeFileSync(join(dir, p), c)
      }
    }
    git('add', '-A')
  }
  const commit = (files: Record<string, string | null>, msg = 'c') => {
    put(files)
    git('commit', '-q', '--allow-empty', '-m', msg)
    return git('rev-parse', 'HEAD')
  }
  return { T, dir, git, put, commit }
}
const jobs = (dir: string, base: string, head: string) => {
  const r = spawnSync('bash', [affected, 'jobs', base, head], { cwd: dir, encoding: 'utf8', env: cleanEnv() })
  return { code: r.status, out: r.stdout.trim() ? r.stdout.trim().split(/\s+/) : [], err: r.stderr }
}

describe('ci-affected.sh jobs: a path class decides the jobs', () => {
  // Every file of the base commit exists, so a change is a change and a deletion is a deletion.
  const seed = {
    'apps/web/src/a.ts': 'a',
    'apps/bridge/src/a.ts': 'a',
    'apps/relay/src/a.ts': 'a',
    'apps/desktop/Sources/a.swift': 'a',
    'apps/mobile/ios/a.swift': 'a',
    'packages/protocol/src/a.ts': 'a',
    'packages/testkit/src/a.ts': 'a',
    'docs/a.md': 'a',
    'CHANGELOG.md': 'a',
    'scripts/a.sh': 'a',
    'pnpm-lock.yaml': 'a',
    'package.json': '{}',
    'biome.json': '{}',
    'tsconfig.base.json': '{}',
    'README.md': 'a',
  }
  const change = (paths: string[]) => {
    const w = work()
    const base = w.commit(seed, 'base')
    const head = w.commit(Object.fromEntries(paths.map((p) => [p, `changed ${p}`])), 'change')
    return jobs(w.dir, base, head)
  }

  it('an unknown path runs everything: a new top-level folder, a file in an unlisted package, a root file', () => {
    for (const p of [
      'brand-new-folder/file.txt',
      'packages/integrations/src/a.ts',
      'plugins/talos-app-mod/a.json',
      'e2e/tests/a.spec.ts',
      'README.md',
      'AGENTS.md',
      '.env.example',
    ]) {
      expect(change([p]).out, p).toEqual(ALL)
    }
  })

  it('a base git cannot find is an error with no job list, never a skip', () => {
    const w = work()
    w.commit(seed, 'base')
    const r = jobs(w.dir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'HEAD')
    expect(r.code).toBe(2)
    expect(r.out).toEqual([])
    expect(jobs(w.dir, '', 'HEAD').code).toBe(2)
  })
})

// ---------- the install and kit tests: only when what they run changed ----------
const kit = (dir: string, base: string, head: string) =>
  spawnSync('bash', [affected, 'kit', base, head], { cwd: dir, encoding: 'utf8', env: cleanEnv() }).status
// What root-install.test.ts and kit-tests.test.ts run: install.sh, kit/, the plugin, the bridge CLI and its packages, the
// lockfile and root config, and the two tests with the helpers they import.
const KIT_INPUTS = [
  'install.sh',
  'kit/scripts/test-hooks.sh',
  'apps/chronos/engine.py',
  'scripts/install-js.sh',
  'scripts/root-install-flags.test.ts',
  'scripts/root-install-harness.ts',
  'scripts/v1-agent-fixture.sh',
  'scripts/kit-tests.test.ts',
  'scripts/kit-run.ts',
]

describe('ci-affected.sh kit: the install and kit tests run only when what they run changed', () => {
  it('each input alone runs them (exit 0)', () => {
    for (const p of KIT_INPUTS) {
      const w = work()
      const base = w.commit({ 'apps/web/src/a.ts': 'a' }, 'base')
      expect(kit(w.dir, base, w.commit({ [p]: 'changed' })), p).toBe(0)
    }
  })
})

// ---------- the base: the last green commit ----------
const ok = (c: string) => `local-ci/${c}\tsuccess\tpassed on ci-runner in 40s`
const greenRows = ALL.map(ok)
const fakeGh = (bin: string) => {
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/bash
case "$1" in
  repo) exit 1 ;;
  api)
    shift
    if [ "$1" = -X ]; then echo "$*" >> "$GH_LOG"; exit 0; fi
    pg=0 p=""
    for a in "$@"; do case "$a" in --paginate) pg=1 ;; repos/*) p="$a" ;; esac; done
    sha="\${p#*commits/}"; sha="\${sha%%/*}"
    [ "\${GH_FAIL_SHA:-}" != "$sha" ] || exit 1
    kind=status; case "$p" in *"/$sha/statuses"*) kind=statuses ;; esac
    echo "GET $sha $kind" >> "$GH_READS"
    # like GitHub: a page holds per_page rows (30 when not asked); --paginate follows every page
    n=30; case "$p" in *per_page=*) n="\${p#*per_page=}"; n="\${n%%&*}" ;; esac
    if [ "$pg" = 1 ]; then cat "$GH_STATUS_DIR/$sha" 2>/dev/null; else head -n "$n" "$GH_STATUS_DIR/$sha" 2>/dev/null; fi
    exit 0 ;;
esac
`,
  )
  chmodSync(join(bin, 'gh'), 0o755)
}

function world() {
  const w = work()
  const origin = join(w.T, 'origin.git')
  const bin = join(w.T, 'bin')
  const statusDir = join(w.T, 'statuses')
  mkdirSync(bin)
  mkdirSync(statusDir)
  fakeGh(bin)
  const status = (sha: string, rows: string[]) => writeFileSync(join(statusDir, sha), `${rows.join('\n')}\n`)
  const env = {
    ...cleanEnv(),
    PATH: `${bin}:${process.env.PATH}`,
    GH_LOG: join(w.T, 'gh.log'),
    GH_READS: join(w.T, 'gh.reads'),
    GH_STATUS_DIR: statusDir,
  }
  // origin/main is whatever was pushed: call publish() after the commits that main has
  const publish = () => {
    rmSync(origin, { recursive: true, force: true })
    execFileSync('git', ['clone', '-q', '--bare', w.dir, origin])
    if (w.git('remote').split('\n').includes('origin')) w.git('remote', 'remove', 'origin')
    w.git('remote', 'add', 'origin', origin)
    w.git('fetch', '-q', 'origin')
  }
  const plan = (head: string, extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [affected, 'plan', 'owner/repo', head], {
      cwd: w.dir,
      encoding: 'utf8',
      env: { ...env, ...extra },
    })
    const [line = '', ...rest] = r.stdout.split('\n')
    return {
      code: r.status,
      jobs: line.trim().split(/\s+/).filter(Boolean),
      why: rest.join('\n').trim(),
      // lines 4 on: "skip <job> <sha of the commit where that job last passed>", and "base <job> <sha>" for every job with one
      skips: rest.filter((l) => l.startsWith('skip ')).map((l) => l.slice(5)),
      bases: rest.filter((l) => l.startsWith('base ')).map((l) => l.slice(5)),
      err: r.stderr,
    }
  }
  return { ...w, status, publish, plan, env }
}
const seedFiles = {
  'apps/web/src/a.ts': 'a',
  'apps/desktop/Sources/a.swift': 'a',
  'apps/mobile/ios/a.swift': 'a',
  'apps/bridge/src/a.ts': 'a',
}
const web = (n = 1) => ({ 'apps/web/src/a.ts': `web ${n}` })

describe("ci-affected.sh plan: each job is compared with the last commit where that job passed, whatever main's colour", () => {
  it('a green parent is the base: a web-only change skips desktop and mobile', () => {
    const w = world()
    const g = w.commit(seedFiles, 'green')
    w.status(g, greenRows)
    const head = w.commit(web(), 'web')
    w.publish()
    const r = w.plan(head)
    expect(r.jobs).toEqual(only())
    expect(r.skips).toEqual([`desktop ${g}`, `mobile ${g}`])
    // every job's base is listed too (report-ci/fast runs the unit tests the change since check's base can reach)
    expect(r.bases).toEqual(ALL.map((j) => `${j} ${g}`))
  })

  it('a status read that fails is not "no status": nothing is skipped, even with a green commit further back', () => {
    const w = world()
    const g = w.commit(seedFiles, 'green')
    w.status(g, greenRows)
    const mid = w.commit({}, 'its statuses cannot be read')
    const head = w.commit(web(), 'web')
    w.publish()
    expect(w.plan(head).jobs).toEqual(only()) // control: with mid readable (and untested) the walk reaches g
    expect(w.plan(head, { GH_FAIL_SHA: mid }).jobs).toEqual(ALL) // the nearest commit fails; g must not be taken instead
    expect(w.plan(head, { GH_FAIL_SHA: head }).jobs).toEqual(ALL) // the head's own statuses
  })
})

// ---------- ci-local.sh with stub jobs ----------
describe('ci-local.sh: it runs the jobs the change can affect and answers honestly for the rest', () => {
  const stubs = [...ALL, 'nyx'].map((j) => `job_${j}() { echo ${j} >> "$CALLS"; }`).join('\n')

  function run(opts: { affectedScript?: boolean } = {}) {
    const w = world()
    const g0 = w.commit(seedFiles, 'seed')
    const origin = join(w.T, 'origin.git')
    w.publish()
    const clone = join(w.T, 'clone')
    execFileSync('git', ['clone', '-q', origin, clone])
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
        cwd: clone,
        encoding: 'utf8',
      }).trim()
    mkdirSync(join(clone, 'scripts'), { recursive: true })
    writeFileSync(join(clone, '.git/info/exclude'), '/scripts/\n') // the scripts under test (the root folder only) are not part of any commit
    const text = readFileSync(join(here, 'ci-local.sh'), 'utf8').replace('\ncd "$WT"\n', `\n${stubs}\ncd "$WT"\n`)
    writeFileSync(join(clone, 'scripts/ci-local.sh'), text)
    copyCiLocalParts(join(clone, 'scripts')) // the parts ci-local.sh sources in place
    const names = [
      'ci-runner.sh',
      'ci-desktop-gate.sh',
      'test-groups.sh',
      'test-groups.txt',
      ...(opts.affectedScript === false ? [] : ['ci-affected.sh']),
    ]
    for (const n of names) writeFileSync(join(clone, 'scripts', n), readFileSync(join(here, n), 'utf8'))
    const home = join(w.T, 'home')
    mkdirSync(home)
    for (const t of ['pnpm', 'bun']) {
      writeFileSync(join(w.T, 'bin', t), '#!/bin/bash\nexit 0\n')
      chmodSync(join(w.T, 'bin', t), 0o755)
    }
    const calls = join(w.T, 'calls')
    const env: Record<string, string> = {
      ...w.env,
      CI_REPO: 'owner/repo',
      CI_MAX_LOAD: '0',
      CI_POLL: '0.05',
      CI_LOCK_TIMEOUT: '30',
      TALOS_CI_NESTED: '0',
      CI_SLOTS: '1',
      HOME: home,
      CALLS: calls,
      TMPDIR: w.T,
      NYX_TEST_ADMIN_URL: '', // a machine not set up for the nyx job; the tests of a set-up machine name a server (NYX)
    }
    // commit in the clone and publish to origin/main, as a push to main leaves it
    const land = (files: Record<string, string | null>, msg: string) => {
      for (const [p, c] of Object.entries(files)) {
        if (c === null) rmSync(join(clone, p))
        else {
          mkdirSync(dirname(join(clone, p)), { recursive: true })
          writeFileSync(join(clone, p), c)
        }
      }
      git('add', '-A')
      git('commit', '-q', '--allow-empty', '-m', msg)
      git('push', '-q', 'origin', 'HEAD:main')
      return git('rev-parse', 'HEAD')
    }
    const start = (args: string[] = ['--ref', 'HEAD']) =>
      spawnSync('bash', [join(clone, 'scripts/ci-local.sh'), ...args], {
        cwd: clone,
        env,
        encoding: 'utf8',
        timeout: 90_000,
        killSignal: 'SIGKILL', // ci-local holds off TERM while a child runs, so a hung run would outlive the timeout
      })
    const ran = () =>
      (() => {
        try {
          return readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).sort()
        } catch {
          return []
        }
      })()
    const posts = () => {
      try {
        return readFileSync(env.GH_LOG as string, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
      } catch {
        return []
      }
    }
    const post = (job: string, state?: string) =>
      posts().filter(
        (l) => l.includes(`context=local-ci/${job} `) && (state === undefined || l.includes(`state=${state} `)),
      )
    return { ...w, g0, clone, land, start, ran, posts, post, env }
  }
  const sorted = (...j: string[]) => [...j].sort()
  // a skip names the commit where the job last passed: here the seed commit, g0
  const SKIP = (r: { g0: string }, j: string) => `description=skipped: no ${j} inputs changed since ${r.g0.slice(0, 7)}`

  it('a web-only change on a green base: check, mod and image run; desktop and mobile are skipped and say so', () => {
    const r = run()
    r.status(r.g0, greenRows)
    r.land(web(), 'web only')
    const out = r.start()
    expect(out.status, out.stdout + out.stderr).toBe(0)
    expect(r.ran()).toEqual(sorted('check', 'mod', 'image'))
    for (const j of ['desktop', 'mobile']) {
      const p = r.post(j)
      expect(p, j).toHaveLength(1) // one answer, success: never a pending first
      expect(p[0], j).toContain('state=success')
      expect(p[0], j).toContain(SKIP(r, j))
      expect(p[0], j).not.toContain('passed on')
    }
    for (const j of ['check', 'mod', 'image']) expect(r.post(j, 'success').join('\n'), j).toContain('passed on')
    expect(out.stdout).toContain('desktop skipped: no desktop inputs changed since')
  })
})
