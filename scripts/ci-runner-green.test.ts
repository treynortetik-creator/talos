// gate-reads: .github/workflows/ci-runner.yml
// ci-runner.sh green: after a push run of main whose commit has all five local-ci/* statuses passed (ci_classify's green), CI
// fast-forwards refs/heads/green to that commit. Fast-forward only, never backwards, never forced; a green that is not an ancestor
// of the commit is refused loudly. Real git (a bare origin and the runner's checkout of it), a fake gh for the statuses.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const runnerYmlPath = join(here, '..', '.github/workflows/ci-runner.yml')
const itRunnerYml = existsSync(runnerYmlPath) ? it : it.skip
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
  const status = (sha: string, states: Record<string, string>, then = false) =>
    statusRows(
      sha,
      Object.entries(states).map(([job, state]) => ({ job, state })),
      then,
    )
  const green = (sha: string) => status(sha, Object.fromEntries(FIVE.map((j) => [j, 'success'])))
  const checkout = () => {
    if (!existsSync(r)) {
      git(T, 'clone', '-q', origin, r)
      mkdirSync(join(r, 'scripts/ci-runner'), { recursive: true })
      cpSync(join(here, 'ci-runner.sh'), join(r, 'scripts/ci-runner.sh'))
      cpSync(join(here, 'ci-runner/green.sh'), join(r, 'scripts/ci-runner/green.sh'))
    }
    return r
  }
  const run = (sha: string, extra: Record<string, string> = {}) => {
    checkout()
    git(r, 'fetch', '-q', 'origin')
    git(r, 'checkout', '-q', '--detach', sha)
    const p = spawnSync('bash', ['scripts/ci-runner.sh', 'green'], {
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
  const tsv = () => {
    const f = join(cache, 'logs/green.tsv')
    return existsSync(f)
      ? readFileSync(f, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => l.split('\t'))
      : []
  }
  const alerts = () =>
    existsSync(join(cache, 'alerts')) ? readdirSync(join(cache, 'alerts')).filter((f) => f.endsWith('.txt')) : []
  const ghCalls = () => (existsSync(join(T, 'gh-calls')) ? readFileSync(join(T, 'gh-calls'), 'utf8') : '')
  const statusReads = () =>
    ghCalls()
      .split('\n')
      .filter((l) => l.includes('/status')).length
  return {
    T,
    origin,
    git,
    commit,
    remoteGreen,
    setGreen,
    status,
    statusRows,
    runInfo,
    green,
    cache,
    BOT,
    URL,
    run,
    tsv,
    alerts,
    ghCalls,
    statusReads,
    checkout,
  }
}

describe('ci-runner.sh green: fast-forward refs/heads/green to a five-green commit of main', () => {
  it('a green verdict fast-forwards green from an ancestor, logged with the previous green', () => {
    const s = setup()
    const c1 = s.commit('base')
    const c2 = s.commit('two')
    const c3 = s.commit('three')
    s.setGreen(c1)
    s.green(c3)
    const r = s.run(c3)
    expect(r.code, r.out).toBe(0)
    expect(s.remoteGreen()).toBe(c3)
    expect(r.out).toContain(`green: moved ${c1.slice(0, 7)} -> ${c3.slice(0, 7)}`)
    expect(s.tsv()[0]?.slice(1)).toEqual([c3, c1, 'moved'])
    expect(c2).not.toBe(c3)
  })

  it.each([
    ['red', { check: 'failure' }, 'red'],
    ['partial', { image: undefined }, 'partial'],
    ['pending', { mobile: 'pending' }, 'pending'],
  ] as const)('a %s verdict moves nothing, and says so', (_name, change, cls) => {
    const s = setup()
    const c1 = s.commit('base')
    const c2 = s.commit('two')
    s.setGreen(c1)
    const states: Record<string, string> = Object.fromEntries(FIVE.map((j) => [j, 'success']))
    for (const [j, st] of Object.entries(change)) {
      if (st === undefined) delete states[j]
      else states[j] = st
    }
    s.status(c2, states)
    const r = s.run(c2)
    expect(r.code, r.out).toBe(0)
    expect(s.remoteGreen()).toBe(c1)
    expect(r.out).toContain(`verdict is ${cls}`)
    expect(s.tsv()).toHaveLength(1)
    expect(s.tsv()[0]?.slice(1)).toEqual([c2, c1, `unchanged: verdict ${cls}`])
    expect(s.statusReads()).toBe(cls === 'red' ? 1 : 3) // red is final at once; not final yet is read again, 3 reads in all
  })

  it('green not an ancestor (moved off main): refused loudly, logged, an alert for the lead, green left alone', () => {
    const s = setup()
    const c1 = s.commit('base')
    const side = s.commit('a side branch, never on main', 'side')
    s.git(join(s.T, 'w'), 'reset', '-q', '--hard', c1)
    const c2 = s.commit('two')
    s.setGreen(side)
    s.green(c2)
    const r = s.run(c2)
    expect(r.code).toBe(1)
    expect(r.out).toContain('::error::')
    expect(r.out).toContain('not an ancestor')
    expect(s.remoteGreen()).toBe(side)
    const row = s.tsv()[0]
    expect(row?.slice(1, 3)).toEqual([c2, side])
    expect(row?.[3]).toMatch(/^refused: /)
    expect(s.alerts()).toHaveLength(1)
  })

  it('statuses that cannot be read are a loud error, not "not green"', () => {
    const s = setup()
    const c1 = s.commit('base')
    const c2 = s.commit('two')
    s.setGreen(c1)
    s.green(c2)
    writeFileSync(join(s.T, 'fail'), '')
    const r = s.run(c2)
    expect(r.code).toBe(1)
    expect(r.out).toContain('::error::')
    expect(s.remoteGreen()).toBe(c1)
    expect(s.tsv()[0]?.[3]).toMatch(/^error: .*HTTP 403/)
    expect(s.alerts()).toHaveLength(1)
  })

  // Trust: only a status GitHub's own token posted (github-actions[bot]) from this workflow's push run of this very commit counts.
  type Row = { job: string; state: string; creator?: string; url?: string }
  const fiveOk = (over: Partial<Record<string, Partial<Row>>> = {}): Row[] =>
    FIVE.map((job) => ({ job, state: 'success', ...over[job] }))

  it('a status by another creator is ignored: five trusted passes read partial, green not moved, the row named', () => {
    const s = setup()
    const c1 = s.commit('base')
    const c2 = s.commit('two')
    s.setGreen(c1)
    s.statusRows(c2, fiveOk({ mobile: { creator: 'someone-else' } }))
    const r = s.run(c2)
    expect(r.code, r.out).toBe(0)
    expect(s.remoteGreen()).toBe(c1)
    expect(r.out).toContain('verdict is partial')
    expect(r.out).toMatch(/untrusted.*local-ci\/mobile.*someone-else/)
    expect(s.tsv()[0]?.slice(1)).toEqual([c2, c1, 'unchanged: verdict partial'])
  })

  it.each([
    'https://github.com/owner/talos-app/actions/runs/100/attempts/1#lemnos and more',
    'https://github.com/owner/talos-app/actions/runs/100/attempts/1#lemnos/x',
    'https://github.com/owner/talos-app/actions/runs/100/jobs/5',
    'https://github.com/owner/talos-app/actions/runs/100x',
    'https://github.com/owner/talos-app/actions/runs/100#',
    'https://github.com/owner/talos-app/actions/runs/100/attempts/#lemnos',
    'https://github.com/owner/talos-app/actions/runs/',
    'https://github.com/owner/talos-app.other/actions/runs/100',
    'https://github.com/other/talos-app/actions/runs/100',
    'http://github.com/owner/talos-app/actions/runs/100',
    'https://example.com/owner/talos-app/actions/runs/100',
    '',
  ])('a status whose link is not exactly a run of this repository is ignored: %j', (url) => {
    const s = setup()
    const c1 = s.commit('base')
    const c2 = s.commit('two')
    s.setGreen(c1)
    s.statusRows(c2, fiveOk({ desktop: { url } }))
    const r = s.run(c2)
    expect(r.code, r.out).toBe(0)
    expect(s.remoteGreen()).toBe(c1)
    expect(r.out).toContain('verdict is partial')
    expect(r.out).toMatch(/untrusted.*local-ci\/desktop/)
  })

  it('a forged success by the bot itself, linked to another run, newer than a real failure, does not count: red', () => {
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
    const r = s.run(c2)
    expect(r.code, r.out).toBe(0)
    expect(s.remoteGreen()).toBe(c1)
    expect(r.out).toContain('verdict is red')
  })

  it('never forces: no --force, no + refspec, and the pre-push hook is not the gate here', () => {
    const text = readFileSync(join(here, 'ci-runner/green.sh'), 'utf8')
    const code = text
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n')
    const pushes = code.split('\n').filter((l) => /\bpush\b/.test(l) && /ci_git_net|git /.test(l))
    expect(pushes).toEqual([expect.stringContaining('push origin "$sha:refs/heads/green"')])
    for (const l of pushes) expect(l).not.toMatch(/--force|\s-f\b|\s\+|"\+|--mirror|--delete/)
    expect(code).not.toMatch(/--force/)
  })
})

describe('the workflow: a green job of its own, push runs of main only', () => {
  type Job = { if?: string; needs?: string[]; permissions?: Record<string, string>; steps: Record<string, unknown>[] }
  const jobs = (): Record<string, Job> =>
    JSON.parse(
      execFileSync(
        'bun',
        [
          '-e',
          'console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text()).jobs))',
          runnerYmlPath,
        ],
        { encoding: 'utf8' },
      ),
    )
  itRunnerYml('green runs after ci on a push of main, alone holds contents: write, and close waits for it', () => {
    const j = jobs()
    const g = j.green as Job
    expect(g.needs).toEqual(['plan', 'ci'])
    expect(g.if).toContain("github.event_name == 'push'")
    expect(g.if).toContain("github.ref == 'refs/heads/main'")
    expect(g.if).toContain('!cancelled()')
    expect(g.permissions).toEqual({ contents: 'write', statuses: 'read', actions: 'read' })
    for (const [name, job] of Object.entries(j))
      if (name !== 'green') expect(job.permissions?.contents, name).not.toBe('write')
    const body = JSON.stringify(g.steps)
    expect(body).toContain('bash scripts/ci-runner.sh green')
    expect(body).not.toContain('ci-local.sh') // no code under test runs beside this token
    expect(j.close?.needs).toContain('green') // close never cancels the run under green
  })
})

// CI_PUSH_MODE=quick: a push posts local-ci/quick and none of the five, so it never moves green. Green means the last full run
// (a release's dispatch, run by hand: docs/CI-LOCAL.md, "--quick"), and a nightly's pass does not count towards it.
describe('ci-runner.sh green: a quick push never moves green', () => {
  it('a quick pass beside four of the five is partial, beside all five it changes nothing (green moves on the five, as before)', () => {
    const s = setup()
    const c1 = s.commit('base')
    const c2 = s.commit('two')
    s.setGreen(c1)
    s.status(c2, {
      quick: 'success',
      check: 'success',
      mod: 'success',
      image: 'success',
      desktop: 'success',
    })
    expect(s.run(c2).out).toContain('verdict is partial')
    expect(s.remoteGreen()).toBe(c1)
    const c3 = s.commit('three')
    s.status(c3, { quick: 'success', ...Object.fromEntries(FIVE.map((j) => [j, 'success'])) })
    expect(s.run(c3).code).toBe(0)
    expect(s.remoteGreen()).toBe(c3)
  })
})
