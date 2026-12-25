// scripts/ci-affected.sh: which of the five CI jobs a change can affect, and which commit it is compared with. Two layers:
//   `jobs <base> <head>`  pure git, one throwaway repo: every path class, the unknown path, renames, deletes, odd names
//   `plan <repo> <head>`  per job, the base is the last commit where THAT job passed (a fake `gh` answers the statuses)
// Nothing here touches a real repository, runner, cache or simulator.
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv } from './ci-test-env'
import { spawnAsync } from './run-async.ts'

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
  return { T, dir, git, commit }
}
const jobs = async (dir: string, base: string, head: string) => {
  const r = await spawnAsync('bash', [affected, 'jobs', base, head], { cwd: dir, encoding: 'utf8', env: cleanEnv() })
  return { code: r.status, out: r.stdout.trim() ? r.stdout.trim().split(/\s+/) : [] }
}

describe.concurrent('ci-affected.sh jobs: a path class decides the jobs', () => {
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
  const change = async (paths: string[]) => {
    const w = work()
    const base = w.commit(seed, 'base')
    const head = w.commit(Object.fromEntries(paths.map((p) => [p, `changed ${p}`])), 'change')
    return await jobs(w.dir, base, head)
  }

  it('an unknown path runs everything: a new top-level folder, a file in an unlisted package, a root file', async () => {
    for (const p of [
      'brand-new-folder/file.txt',
      'packages/integrations/src/a.ts',
      'plugins/talos-app-mod/a.json',
      'e2e/tests/a.spec.ts',
      'README.md',
      'AGENTS.md',
      '.env.example',
    ]) {
      expect((await change([p])).out, p).toEqual(ALL)
    }
  })

  it('a base git cannot find is an error with no job list, never a skip', async () => {
    const w = work()
    w.commit(seed, 'base')
    const r = await jobs(w.dir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'HEAD')
    expect(r.code).toBe(2)
    expect(r.out).toEqual([])
    expect((await jobs(w.dir, '', 'HEAD')).code).toBe(2)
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
  const plan = async (head: string, extra: Record<string, string> = {}) => {
    const r = await spawnAsync('bash', [affected, 'plan', 'owner/repo', head], {
      cwd: w.dir,
      encoding: 'utf8',
      env: { ...env, ...extra },
    })
    const [line = '', ...rest] = r.stdout.split('\n')
    return {
      code: r.status,
      jobs: line.trim().split(/\s+/).filter(Boolean),
      // lines 4 on: "skip <job> <sha of the commit where that job last passed>", and "base <job> <sha>" for every job with one
      skips: rest.filter((l) => l.startsWith('skip ')).map((l) => l.slice(5)),
      bases: rest.filter((l) => l.startsWith('base ')).map((l) => l.slice(5)),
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

describe.concurrent("ci-affected.sh plan: each job is compared with the last commit where that job passed, whatever main's colour", () => {
  it('a green parent is the base: a web-only change skips desktop and mobile', async () => {
    const w = world()
    const g = w.commit(seedFiles, 'green')
    w.status(g, greenRows)
    const head = w.commit(web(), 'web')
    w.publish()
    const r = await w.plan(head)
    expect(r.jobs).toEqual(only())
    expect(r.skips).toEqual([`desktop ${g}`, `mobile ${g}`])
    // every job's base is listed too (report-ci/fast runs the unit tests the change since check's base can reach)
    expect(r.bases).toEqual(ALL.map((j) => `${j} ${g}`))
  })

  it('a status read that fails is not "no status": nothing is skipped, even with a green commit further back', async () => {
    const w = world()
    const g = w.commit(seedFiles, 'green')
    w.status(g, greenRows)
    const mid = w.commit({}, 'its statuses cannot be read')
    const head = w.commit(web(), 'web')
    w.publish()
    expect((await w.plan(head)).jobs).toEqual(only()) // control: with mid readable (and untested) the walk reaches g
    expect((await w.plan(head, { GH_FAIL_SHA: mid })).jobs).toEqual(ALL) // the nearest commit fails; g must not be taken instead
    expect((await w.plan(head, { GH_FAIL_SHA: head })).jobs).toEqual(ALL) // the head's own statuses
  })
})
