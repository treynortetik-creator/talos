// ci-runner.sh green: after a push run of main whose commit has all five local-ci/* statuses passed (ci_classify's green), CI
// fast-forwards refs/heads/green to that commit. Fast-forward only, never backwards, never forced; a green that is not an ancestor
// of the commit is refused loudly. Real git (a bare origin and the runner's checkout of it), a fake gh for the statuses.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { spawnAsync } from './run-async.ts'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const gitEnv = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Builder One',
  GIT_AUTHOR_EMAIL: 'one@example.com',
  GIT_COMMITTER_NAME: 'Builder One',
  GIT_COMMITTER_EMAIL: 'one@example.com',
}
const FIVE = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is no job any more: ad-hoc live runs, docs/CI-LOCAL.md

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'ci-green-'))
  dirs.push(T)
  const git = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', a, { cwd, env: gitEnv, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const origin = join(T, 'origin.git')
  const w = join(T, 'w')
  git(T, 'init', '-q', '--bare', '-b', 'main', origin)
  git(T, 'clone', '-q', origin, w)
  let n = 0
  const commit = (subject: string, branch = 'main') => {
    writeFileSync(join(w, 'f'), `${subject} ${n++}\n`)
    git(w, 'add', '-A')
    git(w, 'commit', '-qm', subject)
    git(w, 'push', '-q', 'origin', `HEAD:${branch}`)
    return git(w, 'rev-parse', 'HEAD')
  }
  const remoteGreen = () => {
    const r = spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/heads/green'], {
      cwd: origin,
      env: gitEnv,
      encoding: 'utf8',
    })
    return r.status === 0 ? r.stdout.trim() : ''
  }
  const setGreen = (sha: string) => git(origin, 'update-ref', 'refs/heads/green', sha)
  // the runner's checkout, where ci-runner.sh runs (actions/checkout of the pushed commit)
  const r = join(T, 'r')
  const cache = join(T, 'cache')
  const bin = join(T, 'bin')
  mkdirSync(bin)
  mkdirSync(join(T, 'status'))
  mkdirSync(join(T, 'runs'))
  // GitHub: a commit's statuses, newest first, from the list endpoint ("context<TAB>state<TAB>description<TAB>creator<TAB>url"
  // rows), and a workflow run ("path<TAB>event<TAB>head_sha", from runs/<id>; runs/<id>.fail makes that read fail, saying what the file says). A file named
  // fail makes every read fail. Every call is written down, so a test can say gh was never asked.
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\necho "$*" >> "${T}/gh-calls"\n[ -f "${T}/fail" ] && { echo "gh: HTTP 403 for this read" >&2; exit 1; }\nall="$*"; case "$all" in *"/commits/"*"/statuses"*) s="\${all#*/commits/}"; s="\${s%%/statuses*}"; cat "${T}/status/$s" 2>/dev/null; [ ! -f "${T}/status/$s.then" ] || mv -f "${T}/status/$s.then" "${T}/status/$s" ;; *"/actions/runs/"*) id="\${all#*/actions/runs/}"; id="\${id%% *}"; [ ! -f "${T}/runs/$id.fail" ] || { cat "${T}/runs/$id.fail" >&2; exit 1; }; cat "${T}/runs/$id" 2>/dev/null ;; esac\nexit 0\n`,
    { mode: 0o755 },
  )
  const BOT = 'github-actions[bot]'
  const URL = 'https://github.com/owner/talos-app/actions/runs/100/attempts/1#lemnos'
  type Row = { job: string; state: string; creator?: string; url?: string }
  const desc = (st: string) => (st === 'success' ? 'passed on ci-runner in 9s' : `${st} on ci-runner`)
  // a workflow run as GitHub tells it: run 100 is, by default, this workflow's push run of the commit under test
  const runInfo = (id: string, path: string, event: string, head: string, branch = 'main') =>
    writeFileSync(join(T, 'runs', id), `${path}\t${event}\t${head}\t${branch}\n`)
  const statusRows = (sha: string, rows: Row[], then = false) => {
    writeFileSync(
      join(T, 'status', then ? `${sha}.then` : sha),
      rows
        .map((r) => `local-ci/${r.job}\t${r.state}\t${desc(r.state)}\t${r.creator ?? BOT}\t${r.url ?? URL}\n`)
        .join(''),
    )
    runInfo('100', '.github/workflows/ci-runner.yml', 'push', sha)
  }
  const checkout = () => {
    if (!existsSync(r)) {
      git(T, 'clone', '-q', origin, r)
      mkdirSync(join(r, 'scripts/ci-runner'), { recursive: true })
      cpSync(join(here, 'ci-runner.sh'), join(r, 'scripts/ci-runner.sh'))
      cpSync(join(here, 'ci-runner/green.sh'), join(r, 'scripts/ci-runner/green.sh'))
    }
    return r
  }
  const run = async (sha: string, extra: Record<string, string> = {}) => {
    checkout()
    git(r, 'fetch', '-q', 'origin')
    git(r, 'checkout', '-q', '--detach', sha)
    const p = await spawnAsync('bash', ['scripts/ci-runner.sh', 'green'], {
      cwd: r,
      env: {
        ...gitEnv,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: T,
        TALOS_CI_CACHE: cache,
        GITHUB_REPOSITORY: 'owner/talos-app',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/heads/main',
        GITHUB_SHA: sha,
        CI_PLAN_SHA: sha,
        GH_TOKEN: 't',
        CI_GREEN_WAIT_S: '0',
        ...extra,
      },
      encoding: 'utf8',
    })
    return { code: p.status, out: p.stdout + p.stderr }
  }
  return { commit, remoteGreen, setGreen, statusRows, runInfo, run }
}

describe.concurrent('ci-runner.sh green: fast-forward refs/heads/green to a five-green commit of main', () => {
  // Trust: only a status GitHub's own token posted (github-actions[bot]) from this workflow's push run of this very commit counts.
  type Row = { job: string; state: string; creator?: string; url?: string }
  const fiveOk = (over: Partial<Record<string, Partial<Row>>> = {}): Row[] =>
    FIVE.map((job) => ({ job, state: 'success', ...over[job] }))

  it('a forged success by the bot itself, linked to another run, newer than a real failure, does not count: red', async () => {
    const s = setup()
    const c1 = s.commit('base')
    const c2 = s.commit('two')
    s.setGreen(c1)
    s.statusRows(c2, [
      { job: 'check', state: 'success', url: 'https://github.com/owner/talos-app/actions/runs/300/attempts/1#lemnos' },
      ...fiveOk().filter((r) => r.job !== 'check'),
      { job: 'check', state: 'failure' },
    ])
    s.runInfo('300', '.github/workflows/ci-runner.yml', 'pull_request', c2)
    const r = await s.run(c2)
    expect(r.code, r.out).toBe(0)
    expect(s.remoteGreen()).toBe(c1)
    expect(r.out).toContain('verdict is red')
  })
})
