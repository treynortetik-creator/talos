// Every job of this repository's workflows runs on our own runners: it has no GitHub-hosted minutes (docs/CI-MACHINES.md, "Hosted
// jobs on our runners"), and a job left on a hosted label would never start. The one exception is a job whose `if:` limits it to
// another repository (the public one), which keeps a hosted label: a self-hosted runner never goes on a public repository, so a
// self-hosted label there is refused. runs-on is read from the parsed YAML of every job, so no spelling (a quoted key, flow style)
// slips past. The jobs moved off GitHub's runners are pinned to the lead's split (the docker, suite and Playwright jobs on
// talos-ci-linux, the light ones on talos-ci-linux-b) and to what a persistent machine needs: time limits that outlast a lock wait,
// a clean checkout that keeps no token, no global install, sudo or apt-get, no fixed host port, event values and secrets only
// through env, the heavy steps under one of CI's own slots of the heavy lock (heavy-lock.sh ci) with a short TMPDIR of their own.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const dir = join(here, '../.github/workflows')
const files = readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))

type Step = {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
  if?: string
  env?: Record<string, string>
  'timeout-minutes'?: number
}
type Job = {
  'runs-on'?: unknown
  needs?: string | string[]
  if?: string
  'timeout-minutes'?: number
  steps?: Step[]
  env?: Record<string, string>
}
type Workflow = { on?: unknown; jobs: Record<string, Job> }
// The repository has no YAML parser of its own; Bun's reads them (as scripts/silent-ci.test.ts does for one workflow).
const parseYaml = (texts: string[]) =>
  JSON.parse(
    execFileSync(
      'bun',
      ['-e', 'console.log(JSON.stringify(process.argv.slice(1).map((t) => Bun.YAML.parse(t))))', ...texts],
      { encoding: 'utf8' },
    ),
  ) as Workflow[]
const text = (f: string) => readFileSync(join(dir, f), 'utf8')
const parsedAll = parseYaml(files.map(text))
const workflows = Object.fromEntries(files.map((f, i) => [f, parsedAll[i] as Workflow]))

const HOSTED = /^(ubuntu|windows|macos)-/i
/** the other repository a job's `if:` limits it to (a public one), or null: a top-level `github.repository == '<owner>/<name>'` term
 * that every run must pass (joined by && only, outside any parentheses: a top-level || could let a run here through) and that is
 * not this repository (talos-app) */
function publicOnly(cond: unknown): string | null {
  if (typeof cond !== 'string') return null
  const terms: string[] = []
  let depth = 0
  let cur = ''
  for (let i = 0; i < cond.length; i++) {
    const c = cond[i]
    if (c === '(') depth++
    if (c === ')') depth--
    if (depth === 0 && cond.startsWith('||', i)) return null
    if (depth === 0 && cond.startsWith('&&', i)) {
      terms.push(cur)
      cur = ''
      i++
      continue
    }
    cur += c
  }
  terms.push(cur)
  for (const t of terms) {
    const m = /^\s*github\.repository\s*==\s*'([^'/\s]+)\/([^'\s]+)'\s*$/.exec(t)
    if (m) return m[2] === 'talos-app' ? null : `${m[1]}/${m[2]}`
  }
  return null
}
/** true when the job's `if:` makes it run only for a pull_request event (a top-level `github.event_name == 'pull_request'` term in an
 * && chain, no top-level ||): the one kind of job allowed a hosted label, so a PR never takes a self-hosted slot */
function prOnly(cond: unknown): boolean {
  if (typeof cond !== 'string') return false
  let depth = 0
  let cur = ''
  const terms: string[] = []
  for (let i = 0; i < cond.length; i++) {
    const c = cond[i]
    if (c === '(') depth++
    if (c === ')') depth--
    if (depth === 0 && cond.startsWith('||', i)) return false
    if (depth === 0 && cond.startsWith('&&', i)) {
      terms.push(cur)
      cur = ''
      i++
      continue
    }
    cur += c
  }
  terms.push(cur)
  return terms.some((t) => t.trim() === "github.event_name == 'pull_request'")
}
/** why one job's runs-on breaks the rule, or null when it keeps it */
function runnerWhy(job: Job): string | null {
  const r = job['runs-on']
  const labels = Array.isArray(r) ? r.map(String) : typeof r === 'string' ? [r] : null
  if (!labels) return `runs-on is not a label or a list of labels (${JSON.stringify(r) ?? 'none'})`
  const pub = publicOnly(job.if)
  if (pub) {
    if (labels.includes('self-hosted')) return `a self-hosted label on a job only for ${pub}, a public repository`
    return null
  }
  const hosted = labels.find((l) => HOSTED.test(l.trim()))
  // a switched-off job (`if: false`) never runs, so a hosted label costs no minutes; it still must not be self-hosted
  if (job.if === false) return labels.includes('self-hosted') ? 'a self-hosted label on a switched-off job' : null
  if (prOnly(job.if)) {
    if (labels.includes('self-hosted')) return 'a self-hosted label on a job that runs for a pull request'
    return hosted ? null : `a pull-request job must use a GitHub-hosted label (${JSON.stringify(r)})`
  }
  if (hosted) return `a GitHub-hosted label (${hosted})`
  if (!Array.isArray(r) || labels[0] !== 'self-hosted')
    return `not a list that starts with self-hosted (${JSON.stringify(r)})`
  return null
}

const NON_PR = "github.event_name != 'pull_request'"
const MAIN_PUSH = "github.event_name == 'push' && github.ref == 'refs/heads/main'"
const MAIN_BROWSER_REDISPATCH =
  "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.redispatch_of != '' && inputs.jobs == 'browser'"
const DIRECT_PR_GUARDS = new Map([
  ['plan', NON_PR],
  ['ci', `!cancelled() && ${NON_PR}`],
  ['inbox', `always() && ${NON_PR}`],
  [
    'green',
    `!cancelled() && ((${MAIN_PUSH}) || (${MAIN_BROWSER_REDISPATCH})) && needs.ci.outputs.superseded != 'true'`,
  ],
  ['relays', `!cancelled() && ${MAIN_PUSH}`],
])
const PLAN_JOBS = ['delphi', 'cyclops', 'hestia', 'titan', 'browser-e2e', 'check-titan', 'browser-titan', 'linux-titan']
const planOutputGuard = (name: string) => `needs.plan.outputs.${name.replaceAll('-', '_')} != ''`
const CLOSE_PR_GUARD = `!cancelled() && needs.plan.result == 'success' && (${PLAN_JOBS.map(planOutputGuard).join(' || ')})`
const NIGHTLY_VERDICT_GUARD =
  "!cancelled() && needs.plan.result == 'success' && (needs.plan.outputs.linux_titan != '' || needs.plan.outputs.linux_titan_off != '')"
const SAME_REPO_PR =
  'github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft'

// Pin the whole conditions. A substring match cannot prove that a different branch of an || skips a PR.
function skipsPullRequests(name: string, job: Job): boolean {
  const condition = (job.if ?? '')
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    .trim()
  if (condition === DIRECT_PR_GUARDS.get(name)) return true
  // These conditions depend on plan, which this same guard checks for a PR skip.
  if (![job.needs].flat().includes('plan')) return false
  if (name === 'close') return condition === CLOSE_PR_GUARD
  // linux-titan waits for browser-titan (issue 437), so its condition carries a status function: it still runs after a skipped,
  // failed or unplanned browser-titan, never after a cancel. Plan's output stays its first term (a PR skips plan: no output).
  if (name === 'linux-titan')
    return condition === `${planOutputGuard(name)} && !cancelled() && (${NON_PR} || (${SAME_REPO_PR}))`
  if (name === 'nightly-verdict') return condition === NIGHTLY_VERDICT_GUARD
  return PLAN_JOBS.includes(name) && condition === `${planOutputGuard(name)} && (${NON_PR} || (${SAME_REPO_PR}))`
}

describe('no job of this repository runs on a GitHub-hosted runner', () => {
  it('every job of every workflow keeps the rule (read from the parsed YAML)', () => {
    let n = 0
    for (const f of files)
      for (const [name, job] of Object.entries(workflows[f]?.jobs ?? {})) {
        n++
        expect(runnerWhy(job), `${f} ${name}: ${JSON.stringify(job['runs-on'])}`).toBeNull()
      }
    expect(n).toBeGreaterThanOrEqual(25)
  })
  it('the only hosted job of this repository is the pull-request one, and no job that runs for a pull request is self-hosted', () => {
    const hosted = files.flatMap((f) =>
      Object.entries(workflows[f]?.jobs ?? {})
        .filter(([, j]) => !publicOnly(j.if) && [j['runs-on']].flat().some((l) => HOSTED.test(String(l))))
        .map(([name, j]) => [f, name, j['runs-on']]),
    )
    expect(hosted).toEqual([['ci-runner.yml', 'pr-hosted', 'ubuntu-latest']])
    const wf = workflows['ci-runner.yml'] as Workflow
    // every other job of the PR-triggered workflow is skipped for a pull request: directly, or because plan (skipped) is its need
    for (const [name, j] of Object.entries(wf.jobs)) {
      if (name === 'pr-hosted') continue
      expect(skipsPullRequests(name, j), `${name}: ${j.if}`).toBe(true)
    }
  })
  it.each([
    ['plan', "inputs.x || github.event_name != 'pull_request'"],
    ['titan', "always() || needs.plan.outputs.titan != ''"],
    ['close', "needs.plan.result == 'success' || inputs.x"],
    ['inbox', 'always()'],
    ['green', 'always()'],
    ['relays', 'always()'],
  ])('rejects a PR-capable condition for %s', (name, condition) => {
    const job = (workflows['ci-runner.yml'] as Workflow).jobs[name]
    expect(skipsPullRequests(name, { ...job, if: condition })).toBe(false)
  })
  it('checks that an output-dependent job really needs plan', () => {
    const jobs = (workflows['ci-runner.yml'] as Workflow).jobs
    const { if: condition } = jobs.titan as Job
    expect(skipsPullRequests('titan', { if: condition })).toBe(false)
  })
  it('pr-hosted: the fork refusal comes before the checkout, nothing writes statuses or reads a secret, no heavy lock or runner cache', () => {
    const j = (workflows['ci-runner.yml'] as Workflow).jobs['pr-hosted'] as Job & {
      permissions?: Record<string, string>
    }
    expect(j.permissions).toEqual({ contents: 'read' })
    const steps = j.steps ?? []
    expect(steps[0]?.name).toBe('Refuse a fork before fetching anything of it')
    const co = steps.findIndex((s) => String(s.uses).startsWith('actions/checkout@'))
    expect(co).toBeGreaterThan(0)
    expect(steps[co]?.with?.['persist-credentials']).toBe(false)
    const body = JSON.stringify(j)
    expect(body).not.toMatch(/secrets\.|GH_TOKEN|statuses|heavy-lock|talos-ci|ci-local\.sh|ci-runner\.sh|self-hosted/)
  })
  it('pr-hosted is switched off with `if: false` (hosted minutes ran out 2026-12-05), and no self-hosted job runs for a PR', () => {
    const wf = workflows['ci-runner.yml'] as Workflow
    expect((wf.jobs['pr-hosted'] as Job).if).toBe(false)
    expect(text('ci-runner.yml')).toMatch(/^ {4}if: false /m)
    for (const [name, j] of Object.entries(wf.jobs)) {
      if (name === 'pr-hosted') continue
      expect(prOnly(j.if), `${name} must not be a pull-request job`).toBe(false)
      expect(
        [j['runs-on']].flat().some((l) => HOSTED.test(String(l))),
        `${name} is hosted`,
      ).toBe(false)
    }
  })
  it('a PR run is cancelled by the next push to that PR, and a push or a release run never is', () => {
    const t = text('ci-runner.yml')
    expect(t).toMatch(/group: ci-runner-\$\{\{ github\.event_name == 'pull_request' && format\('pr-\{0\}'/)
    expect(t).toMatch(/cancel-in-progress: \$\{\{ github\.event_name != 'push' && github\.event_name != 'schedule'/)
  })
  it('the public-only job keeps its hosted label, and its if: is what makes it so', () => {
    const pub = files.flatMap((f) =>
      Object.entries(workflows[f]?.jobs ?? {})
        .filter(([, j]) => publicOnly(j.if))
        .map(([name, j]) => [f, name, j['runs-on']]),
    )
    expect(pub).toEqual([['relay-image.yml', 'image', 'ubuntu-latest']])
  })
  // Whole workflows through the same parser and the same rule, in the spellings a line regex would miss.
  const job = (yaml: string) => parseYaml([yaml])[0]?.jobs.x as Job
  it.each([
    ['a plain hosted label', 'jobs:\n  x:\n    runs-on: ubuntu-latest\n', 'GitHub-hosted'],
    ['a quoted key', 'jobs:\n  x:\n    "runs-on": ubuntu-24.04\n', 'GitHub-hosted'],
    ['flow style', 'jobs:\n  x: { runs-on: macos-15, steps: [] }\n', 'GitHub-hosted'],
    ['a flow list', 'jobs:\n  x: { "runs-on": [ubuntu-latest] }\n', 'GitHub-hosted'],
    ['a block list', 'jobs:\n  x:\n    runs-on:\n      - self-hosted\n      - windows-2022\n', 'GitHub-hosted'],
    ['a bare self-hosted string', 'jobs:\n  x:\n    runs-on: self-hosted\n', 'not a list'],
    ['a list without self-hosted first', 'jobs:\n  x:\n    runs-on: [Linux, talos-ci-linux]\n', 'not a list'],
    ['a runner group', 'jobs:\n  x:\n    runs-on:\n      group: big\n', 'not a label'],
    ['no runs-on', 'jobs:\n  x:\n    steps: []\n', 'not a label'],
    ['an expression', 'jobs:\n  x:\n    runs-on: ${{ matrix.os }}\n', 'not a list'],
    [
      'a self-hosted label on a public-only job',
      "jobs:\n  x:\n    if: github.repository == 'someone/talos' && github.event_name == 'release'\n    runs-on: [self-hosted, Linux, talos-ci-linux]\n",
      'public repository',
    ],
    [
      'a hosted label on a job limited to this repository',
      "jobs:\n  x:\n    if: github.repository == 'someone/talos-app'\n    runs-on: ubuntu-latest\n",
      'GitHub-hosted',
    ],
    [
      'a hosted label on a job whose if: can also pass here',
      "jobs:\n  x:\n    if: github.repository == 'someone/talos' || github.event_name == 'push'\n    runs-on: ubuntu-latest\n",
      'GitHub-hosted',
    ],
    [
      'a hosted label on a job whose if: only says the repository is not another',
      "jobs:\n  x:\n    if: github.repository != 'someone/talos'\n    runs-on: ubuntu-latest\n",
      'GitHub-hosted',
    ],
    [
      'a self-hosted label on a job that runs for a pull request',
      "jobs:\n  x:\n    if: github.event_name == 'pull_request'\n    runs-on: [self-hosted, Linux, talos-ci-linux]\n",
      'self-hosted label on a job that runs for a pull request',
    ],
    [
      'a hosted label on a job whose if: lets a push through too',
      "jobs:\n  x:\n    if: github.event_name == 'pull_request' || github.event_name == 'push'\n    runs-on: ubuntu-latest\n",
      'GitHub-hosted',
    ],
  ])('refuses %s', (_n, yaml, why) => {
    expect(runnerWhy(job(yaml))).toContain(why)
  })
  it.each([
    ['talos-ci-linux', 'jobs:\n  x:\n    runs-on: [self-hosted, Linux, talos-ci-linux]\n'],
    ['talos-ci-linux-b', 'jobs:\n  x:\n    "runs-on": [self-hosted, Linux, talos-ci-linux-b]\n'],
    ['a Mac', 'jobs:\n  x: { runs-on: [self-hosted, macOS, ARM64, talos-ci] }\n'],
    [
      'an expression label',
      `jobs:\n  x:\n    runs-on: [self-hosted, Linux, "\${{ needs.plan.outputs.linux_label || 'talos-ci-linux' }}"]\n`,
    ],
    [
      'a hosted label on a public-only job',
      "jobs:\n  x:\n    if: github.repository == 'someone/talos' && (github.event_name == 'release' || github.ref == 'refs/heads/main')\n    runs-on: ubuntu-latest\n",
    ],
    [
      'a hosted label on a pull-request-only job',
      "jobs:\n  x:\n    if: github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository\n    runs-on: ubuntu-latest\n",
    ],
  ])('accepts %s', (_n, yaml) => {
    expect(runnerWhy(job(yaml))).toBeNull()
  })
})

const MOVED: Record<string, Record<string, string>> = {
  'ci.yml': { check: 'talos-ci-linux', mod: 'talos-ci-linux', browser: 'talos-ci-linux', image: 'talos-ci-linux' },
  'mod-canary.yml': { canary: 'talos-ci-linux-b' },
  'silent-ci.yml': { sweep: 'talos-ci-linux-b' },
  'web-bundle-deploy.yml': { seen: 'talos-ci-linux-b' },
  'web-bundle.yml': {
    resolve: 'talos-ci-linux-b',
    build: 'talos-ci-linux-b',
    publish: 'talos-ci-linux-b',
    specs: 'talos-ci-linux',
    report: 'talos-ci-linux-b',
  },
}
const jobsOf = (f: string) => Object.entries(workflows[f]?.jobs ?? {})
const allSteps = (f: string) => jobsOf(f).flatMap(([, j]) => j.steps ?? [])
const HEAVY = /pnpm test|test:bun|test:contract|capture-schedules|test:browser|test:e2e|docker build |old-client\.sh/
const heldSteps = (j: Job) => (j.steps ?? []).filter((s) => HEAVY.test(s.run ?? ''))
// what each held job holds: its heavy steps, one hold each
const HELD: Array<[string, string, number]> = [
  ['ci.yml', 'check', 1],
  ['ci.yml', 'browser', 1],
  ['ci.yml', 'image', 1],
  ['web-bundle.yml', 'specs', 1],
]

describe('the jobs moved off GitHub’s runners', () => {
  it('run on the label the lead chose for each, and every job of those workflows is listed here', () => {
    for (const [f, jobs] of Object.entries(MOVED)) {
      expect(Object.keys(workflows[f]?.jobs ?? {}).sort(), f).toEqual(Object.keys(jobs).sort())
      for (const [name, label] of Object.entries(jobs))
        expect(workflows[f]?.jobs[name]?.['runs-on'], `${f} ${name}`).toEqual(['self-hosted', 'Linux', label])
    }
  })
  it('none can run on a pull request (so no fork can reach these runners through them)', () => {
    for (const f of Object.keys(MOVED)) {
      const on = workflows[f]?.on
      const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {})
      expect(events, f).not.toContain('pull_request')
      expect(events, f).not.toContain('pull_request_target')
    }
  })
  it('each has a time limit of its own', () => {
    for (const [f, jobs] of Object.entries(MOVED))
      for (const name of Object.keys(jobs)) {
        const t = workflows[f]?.jobs[name]?.['timeout-minutes']
        expect(typeof t === 'number' && t > 0 && t <= 120, `${f} ${name}: ${t}`).toBe(true)
      }
  })
  it('every checkout is clean and keeps no token in .git/config', () => {
    let n = 0
    for (const f of Object.keys(MOVED))
      for (const s of allSteps(f).filter((x) => String(x.uses).startsWith('actions/checkout@'))) {
        n++
        expect(s.with?.clean, f).toBe(true)
        expect(s.with?.['persist-credentials'], f).toBe(false)
      }
    expect(n).toBeGreaterThanOrEqual(8)
  })
  it('a job that never checks out runs no script of the repository (its cleanup included)', () => {
    for (const f of Object.keys(MOVED))
      for (const [name, j] of jobsOf(f)) {
        if ((j.steps ?? []).some((s) => String(s.uses).startsWith('actions/checkout@'))) continue
        for (const s of j.steps ?? []) expect(s.run ?? '', `${f} ${name}: ${s.name}`).not.toMatch(/scripts\/|hashFiles/)
        expect(JSON.stringify(j.steps), `${f} ${name}`).not.toMatch(/hashFiles\('scripts/)
      }
  })
  it('every action is pinned by commit sha', () => {
    for (const f of Object.keys(MOVED))
      for (const s of allSteps(f).filter((x) => x.uses)) expect(s.uses, f).toMatch(/@[0-9a-f]{40}$/)
  })
  it('nothing needs a pristine VM: no sudo, apt-get, global npm install or playwright --with-deps', () => {
    for (const f of Object.keys(MOVED))
      for (const s of allSteps(f).filter((x) => x.run))
        expect(s.run, `${f}: ${s.name ?? s.run}`).not.toMatch(
          /\bsudo\b|apt-get|\bapt install|npm (i|install) (-g|--global)|--global|--with-deps|install-deps/,
        )
  })
  it('the tools step counts only the bun on PATH (these jobs never run the cache’s copy)', () => {
    let n = 0
    for (const f of Object.keys(MOVED))
      for (const s of allSteps(f).filter((x) => /ci-runner\.sh tools/.test(x.run ?? ''))) {
        n++
        expect(s.run, f).toBe('bash scripts/ci-runner.sh tools --path-only | tee -a "$GITHUB_OUTPUT"')
      }
    expect(n).toBeGreaterThanOrEqual(7)
  })
  it('a tools step runs under pipefail, so a failed `tools` fails the step (shell: bash for the whole workflow, or the step)', () => {
    for (const f of Object.keys(MOVED))
      for (const [name, j] of jobsOf(f))
        for (const s of (j.steps ?? []).filter((x) => /ci-runner\.sh tools/.test(x.run ?? ''))) {
          const wf = workflows[f] as Workflow & { defaults?: { run?: { shell?: string } } }
          expect((s as Step & { shell?: string }).shell ?? wf.defaults?.run?.shell, `${f} ${name}`).toBe('bash')
        }
  })
  it('no fixed host port or unbounded Docker prune; every docker name is this run’s own; no docker login', () => {
    for (const f of Object.keys(MOVED)) {
      const t = text(f)
      expect(t, f).not.toMatch(/-p \d+:\d+|--publish \d+:\d+|localhost:8080/)
      const allowedPrunes = [
        /^docker builder prune -af --keep-storage "\$\{CI_DOCKER_CACHE_KEEP:-20GB\}" \|\| echo "::warning::Docker build cache prune failed"$/,
        /^docker image prune -f \|\| echo "::warning::Docker dangling image prune failed"$/,
      ]
      const pruneLines = t
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /docker .*prune/.test(line))
      for (const line of pruneLines)
        expect(
          allowedPrunes.some((pattern) => pattern.test(line)),
          f,
        ).toBe(true)
      expect(t, f).not.toMatch(/docker rmi -f \$\(/)
      expect(t, f).not.toMatch(/talos-relay:build|--name relay\b|-t talos-relay /)
      expect(t, f).not.toMatch(/docker login/) // no per-run DOCKER_CONFIG is needed: nothing here logs in
    }
  })
  it('no expression and no secret inside a run script: event values and tokens go through env', () => {
    for (const f of Object.keys(MOVED))
      for (const s of allSteps(f).filter((x) => x.run)) expect(s.run, `${f}: ${s.name ?? s.run}`).not.toContain('${{')
  })
  it('no set -x anywhere a secret could be in the environment', () => {
    for (const f of Object.keys(MOVED)) expect(text(f), f).not.toMatch(/set -[a-wyz]*x|set -o xtrace|bash -x/)
  })
  it('the heavy work holds one of CI’s heavy slots, once per job, with its own TMPDIR; the light jobs take none', () => {
    for (const [f, name, n] of HELD) {
      const steps = heldSteps(workflows[f]?.jobs[name] as Job)
      expect(steps.length, `${f} ${name}`).toBe(n)
      for (const s of steps) {
        expect(s.run, `${f} ${name}: ${s.name}`).toMatch(/bash scripts\/heavy-lock\.sh (ci|"\$mode") /)
        if (name !== 'image') expect(s.run, `${f} ${name}`).toMatch(/TMPDIR="\$SUITE_TMP" /)
      }
    }
    for (const [f, jobs] of Object.entries(MOVED))
      for (const name of Object.keys(jobs)) {
        if (HELD.some(([hf, hn]) => hf === f && hn === name)) continue
        expect(JSON.stringify(workflows[f]?.jobs[name]), `${f} ${name}`).not.toMatch(/heavy-lock\.sh/)
        expect(heldSteps(workflows[f]?.jobs[name] as Job), `${f} ${name}`).toEqual([])
      }
  })
  it('a held step’s limit outlasts its lock wait plus a run, and its job’s limit outlasts the held step plus setup', () => {
    for (const [f, name] of HELD) {
      const j = workflows[f]?.jobs[name] as Job
      for (const s of heldSteps(j)) {
        const wait = Number(s.env?.HEAVY_LOCK_TIMEOUT ?? j.env?.HEAVY_LOCK_TIMEOUT) / 60
        const step = Number(s['timeout-minutes'])
        expect(wait, `${f} ${name}`).toBe(45)
        expect(step, `${f} ${name}`).toBeGreaterThanOrEqual(wait + 20) // a run of 10 minutes at least, and 10 to spare
        expect(Number(j['timeout-minutes']), `${f} ${name}`).toBeGreaterThanOrEqual(step + 15)
      }
    }
  })
  it('the check job’s held step also runs the real-sandbox worker test, with the switch set on that one command and a skip failing the step', () => {
    const steps = heldSteps(workflows['ci.yml']?.jobs.check as Job)
    expect(steps.length).toBe(1)
    const run = steps[0]?.run ?? ''
    const lines = run.split('\n').filter((l) => l.includes('scripts/sandbox-workers.test.ts'))
    expect(lines.length).toBeGreaterThan(0)
    expect(run).toMatch(
      /TALOS_SANDBOX_E2E=1 pnpm exec vitest run --project scripts scripts\/sandbox-workers\.test\.ts --retry=0 /,
    )
    // set for that command alone: never workflow-wide, job-wide or step-wide, never on another line of the script
    const code = text('ci.yml')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n')
    expect(code.match(/TALOS_SANDBOX_E2E/g)?.length).toBe(1)
    // a skipped file would pass in silence: the step reads the no-silent-skip count and fails unless every test ran
    expect(run).toContain('--reporter=./scripts/ci-no-silent-skip.ts')
    expect(run).toMatch(
      /grep -qE "no-silent-skip: scripts\/sandbox-workers\.test\.ts: \(\[1-9\]\[0-9\]\*\) of \\1 ran"/,
    )
  })
  it('a job that makes a scratch or temp folder removes it in its last, always() step', () => {
    for (const [f, jobs] of Object.entries(MOVED))
      for (const name of Object.keys(jobs)) {
        const steps = workflows[f]?.jobs[name]?.steps ?? []
        const last = steps[steps.length - 1]
        for (const v of ['RUN_TMP', 'SUITE_TMP']) {
          if (!steps.some((s) => new RegExp(`${v}=`).test(s.run ?? ''))) continue
          expect(last?.if, `${f} ${name}`).toMatch(/^always\(\)/)
          expect(last?.run, `${f} ${name} ${v}`).toContain(`rm -rf "$${v}"`)
        }
      }
  })
})

// The TMPDIR step's own bash: a short folder of the run's own under /tmp, 0700 (the tests'
// socket files, a test home's run/hub.sock, live under it).
describe('the held suites’ TMPDIR', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const stepsOf = () =>
    HELD.filter(([, n]) => n !== 'image').map(
      ([f, n]) => (workflows[f]?.jobs[n]?.steps ?? []).find((s) => /SUITE_TMP=/.test(s.run ?? '')) as Step,
    )
  it('every held suite job has the same step', () => {
    const runs = stepsOf().map((s) => s?.run)
    expect(runs.length).toBe(3)
    for (const r of runs) expect(r).toBe(runs[0])
  })
  const run = (runnerTemp: string, home: string) => {
    const env = mkdtempSync(join(tmpdir(), 'suite-tmp-'))
    dirs.push(env)
    const r = spawnSync('bash', ['-c', stepsOf()[0]?.run ?? 'exit 9'], {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: home,
        RUNNER_TEMP: runnerTemp,
        GITHUB_ENV: join(env, 'env'),
        GITHUB_RUN_ID: '12345678901',
        GITHUB_RUN_ATTEMPT: '2',
        GITHUB_JOB: 'browser',
      },
      encoding: 'utf8',
    })
    const out = readFileSync(join(env, 'env'), 'utf8').trim()
    return { status: r.status, dir: out.replace(/^SUITE_TMP=/, '') }
  }
  it('a folder under /tmp named for this run, attempt and job, 0700, made empty: never under the runner temp', () => {
    const base = mkdtempSync(join(tmpdir(), 'rt-'))
    dirs.push(base)
    const want = '/tmp/tci-12345678901-2-browser' // two jobs of one run never share it, even on one machine
    rmSync(want, { recursive: true, force: true })
    mkdirSync(join(want, 'left-over'), { recursive: true })
    const r = run(base, '/h')
    expect(r.status).toBe(0)
    expect(r.dir).toBe(want)
    expect(readdirSync(r.dir)).toEqual([]) // an earlier attempt's leftovers are gone
    expect(statSync(r.dir).mode & 0o777).toBe(0o700)
    rmSync(r.dir, { recursive: true, force: true })
  })
})

describe("ci-runner.yml: main's browser job runs on Titan's Linux runners, never on the Mac", () => {
  const wf = workflows['ci-runner.yml'] as Workflow
  const MAC = /macOS|ARM64|m5-max|talos-ci(?!-)/
  const labelsOf = (j: Job) => [j['runs-on']].flat().map(String)
  const bt = wf.jobs['browser-titan'] as Job & { permissions?: Record<string, string> }

  it('browser-titan targets the Titan labels and none of the M5 ones', () => {
    expect(bt).toBeDefined()
    expect(labelsOf(bt)).toEqual(['self-hosted', 'Linux', 'talos-ci-linux'])
    for (const l of labelsOf(bt)) expect(l).not.toMatch(MAC)
  })
  it('the only job that runs `browser` as its own context is browser-titan; no macOS job is handed it', () => {
    const runsBrowser = Object.entries(wf.jobs)
      .filter(([, j]) => j.env?.CI_RUN_JOBS === 'browser')
      .map(([name]) => name)
    expect(runsBrowser).toEqual(['browser-titan'])
    for (const [name, j] of Object.entries(wf.jobs))
      if (labelsOf(j).some((l) => MAC.test(l))) expect(j.env?.CI_RUN_JOBS, name).not.toBe('browser')
  })
  it('it posts local-ci/ only, under its own link, for a push or a dispatch and never a pull request', () => {
    expect(bt.env?.CI_RUN_PREFIX).toMatch(/^\$\{\{ needs\.plan\.outputs\.browser_titan \}\}$/)
    expect(bt.env?.CI_STATUS_URL).toMatch(/#browser-titan$/)
    expect(bt.if).toMatch(/^needs\.plan\.outputs\.browser_titan != ''/)
    expect(bt.permissions).toEqual({ statuses: 'write', contents: 'read', actions: 'write' })
  })
  it('the host switch is read from the repository variable by plan, by the Mac run (which refuses an unknown one) and by browser-titan', () => {
    for (const name of ['plan', 'ci', 'browser-titan'])
      expect(wf.jobs[name]?.env?.CI_BROWSER_HOST, name).toMatch(/^\$\{\{ vars\.CI_BROWSER_HOST \}\}$/)
  })
  it('a RUNNER fault is re-dispatched by a step that runs even when the run step failed, and never fails the commit itself', () => {
    const step = (bt.steps ?? []).find((s) => s.run === 'bash scripts/ci-runner.sh redispatch')
    expect(step?.if).toMatch(/^always\(\)/)
    expect((step as { 'continue-on-error'?: boolean } | undefined)?.['continue-on-error']).toBe(true)
  })
  it('the ci job may cancel its own run (browser-wait, for a queued browser-titan close cannot reach because green needs it)', () => {
    expect((wf.jobs.ci as Job & { permissions?: Record<string, string> }).permissions?.actions).toBe('write')
  })
  it('green needs browser-titan, so it never reads the commit before browser has ended', () => {
    expect((wf.jobs.green as Job & { needs?: string[] }).needs).toContain('browser-titan')
  })
  it('the ci job waits for browser-titan in a step of its own (browser-wait), apart from the fallback that takes image', () => {
    const steps = wf.jobs.ci?.steps ?? []
    const wait = steps.find((s) => s.run === 'exec bash scripts/ci-runner.sh browser-wait')
    const fb = steps.find((s) => s.run === 'exec bash scripts/ci-runner.sh fallback')
    expect(wait?.if).toContain("needs.plan.outputs.browser_remote != ''")
    expect(fb?.if).not.toContain('browser')
    expect(steps.indexOf(wait as Step)).toBeGreaterThan(steps.indexOf(fb as Step))
  })
  it('the re-dispatch step comes after the sweep, so a killed run step closed as RUNNER is seen, and never runs for a cancel', () => {
    const steps = bt.steps ?? []
    const sweep = steps.findIndex((s) => (s.run ?? '').includes('ci-runner.sh sweep'))
    const re = steps.findIndex((s) => s.run === 'bash scripts/ci-runner.sh redispatch')
    expect(sweep).toBeGreaterThan(0)
    expect(re).toBeGreaterThan(sweep)
    expect(steps[re]?.if).toContain('!cancelled()')
  })
  it('close cancels a browser-titan that is still queued after its wait (no early exit that leaves it holding the group)', () => {
    const close = (wf.jobs.close?.steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(close).not.toContain('is not cancelled')
  })
  it('browser-titan is not in close’s reach: a queued one is waited for, never cancelled with the run', () => {
    const close = (wf.jobs.close?.steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(close).toContain('.name == "browser-titan"')
    expect(close).toContain('$1 == "browser-titan" && $2 != "completed"')
  })
  it('issue 437: browser-titan takes its Titan slot first: linux-titan needs it, and still runs after a skipped or failed one but not a cancel', () => {
    const lt = wf.jobs['linux-titan'] as Job
    expect([lt.needs].flat()).toEqual(['plan', 'browser-titan'])
    expect(lt.if).toMatch(/^needs\.plan\.outputs\.linux_titan != '' && !cancelled\(\) && /)
    expect(lt.if).not.toContain('always()') // always() would run it after a cancel
    // browser-titan itself waits for nothing but plan (ci-runner-machines.test.ts pins that only the nightly's plan sets linux_titan)
    expect([bt.needs].flat()).toEqual(['plan'])
  })
  it('issue 437: browser-titan’s step limit is its lock-wait budget plus its run plus a margin, and its job limit covers the step', () => {
    const step = (bt.steps ?? []).find((s) => s.run === 'exec bash scripts/ci-runner.sh run') as Step
    const waitS = Number(step.env?.CI_BROWSER_LOCK_WAIT)
    expect(waitS).toBe(2700) // the same 45 minutes as a held step's HEAVY_LOCK_TIMEOUT and CI_PART_LOCK_WAIT_MAX
    const runS = Number(step.env?.CI_BROWSER_RUN_LIMIT)
    expect(runS).toBe(4800) // ci-local.sh stops the tests at this: the run is bounded at 80 minutes by itself, not only by the step
    expect(step['timeout-minutes']).toBe(waitS / 60 + runS / 60 + 5) // wait (one deadline from the step's start) + the run's limit + margin
    expect(Number(bt['timeout-minutes'])).toBeGreaterThanOrEqual(Number(step['timeout-minutes']) + 15)
  })
  it('issue 437: browser-wait outlasts the whole browser job, and the ci job outlasts browser-wait', () => {
    const wait = (wf.jobs.ci?.steps ?? []).find((s) => s.run === 'exec bash scripts/ci-runner.sh browser-wait') as Step
    expect(Number(wait['timeout-minutes'])).toBeGreaterThanOrEqual(Number(bt['timeout-minutes']))
    expect(Number(wf.jobs.ci?.['timeout-minutes'])).toBeGreaterThan(Number(wait['timeout-minutes']) + 90 + 60 + 60) // the run step, the fallback, the rest
    // the plan's browser answer tells browser-wait whether the job was planned: a planned job that is absent is not "offline"
    expect(wait.env?.CI_BROWSER_PLANNED).toBe('${{ needs.plan.outputs.browser_titan }}')
  })
  it('issue 437: close waits for a linux-titan that is still starting (it needs browser-titan now), and never cancels it as "queued"', () => {
    const close = (wf.jobs.close?.steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(close).toContain('$1 == "linux-titan" && $2 != "completed"')
  })
  it('issue 437: a nightly verdict job reads the run’s lane statuses after every lane job, and only a nightly (plan’s lane outputs) reaches it', () => {
    const v = wf.jobs['nightly-verdict'] as Job & { permissions?: Record<string, string> }
    expect(v).toBeDefined()
    expect([v.needs].flat().sort()).toEqual(['browser-titan', 'ci', 'linux-titan', 'plan'])
    expect(
      String(v.if)
        .replace(/^\$\{\{/, '')
        .replace(/\}\}$/, '')
        .trim(),
    ).toBe(NIGHTLY_VERDICT_GUARD)
    expect(skipsPullRequests('nightly-verdict', v)).toBe(true)
    expect(v['runs-on']).toEqual(['self-hosted', 'macOS', 'ARM64', 'talos-ci']) // Lemnos: it needs no Titan slot
    expect((v as { 'continue-on-error'?: boolean })['continue-on-error']).toBeUndefined() // a red verdict must fail the run
    expect(v.permissions).toEqual({ statuses: 'read', contents: 'read' })
    expect((v.steps ?? []).some((s) => s.run === 'bash scripts/ci-runner.sh nightly-verdict')).toBe(true)
  })
  it('pr-hosted stays off', () => {
    expect((wf.jobs['pr-hosted'] as Job).if).toBe(false)
  })
})

// The nightly's Linux lane (CI_NIGHTLY_LANES=on, docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)") and the two switches
describe('ci-runner.yml: the nightly lanes and the quick pushes', () => {
  const wf = workflows['ci-runner.yml'] as Workflow
  const lt = wf.jobs['linux-titan'] as Job & { permissions?: Record<string, string>; 'continue-on-error'?: boolean }
  const raw = text('ci-runner.yml')

  it("linux-titan runs on Titan's second runner, never on a Mac or the first Titan runner (a push landing meanwhile must not queue behind it)", () => {
    expect(lt).toBeDefined()
    expect(lt['runs-on']).toEqual(['self-hosted', 'Linux', 'talos-ci-linux-b'])
  })
  it('it has a time limit that outlasts its two held steps plus setup, and each step has its own', () => {
    const steps = (lt.steps ?? []).filter((s) => (s.run ?? '').includes('ci-runner.sh run'))
    expect(steps.map((s) => s['timeout-minutes'])).toEqual([90, 30])
    expect(lt['timeout-minutes']).toBeGreaterThan(90 + 30)
    expect(lt['timeout-minutes']).toBeLessThanOrEqual(150)
  })
  it("no pull request reaches it: it starts from plan's linux_titan output, and plan is skipped for a PR", () => {
    expect(skipsPullRequests('linux-titan', lt)).toBe(true)
    expect(lt.if).toMatch(/^needs\.plan\.outputs\.linux_titan != ''/)
  })
  it("the heavy slot: both steps go through ci-runner.sh run (ci-local.sh takes Titan's heavy lock), report-ci, check then linux, and the second runs after a red first", () => {
    const steps = (lt.steps ?? []).filter((s) => (s.run ?? '').includes('ci-runner.sh run'))
    expect(steps.map((s) => s.run)).toEqual([
      'exec bash scripts/ci-runner.sh run',
      'exec bash scripts/ci-runner.sh run',
    ])
    expect(steps.map((s) => s.env?.CI_RUN_JOBS)).toEqual(['check', 'linux'])
    for (const s of steps) expect(s.env?.CI_RUN_PREFIX).toBe('report-ci')
    expect(steps[1]?.if).toContain('!cancelled()')
    // never the main or the pull-request contexts: the lane is report-only, and the job never fails the run
    expect(lt['continue-on-error']).toBe(true)
    expect(JSON.stringify(lt.env)).not.toContain('local-ci')
    expect(lt.env?.CI_STATUS_URL).toMatch(/#linux-titan$/)
    // no direct heavy-lock call, no held docker/test command of its own
    expect((lt.steps ?? []).map((s) => s.run ?? '').join('\n')).not.toMatch(/heavy-lock|pnpm test|docker build/)
  })
  it("no macOS job is told by name to run the lane (check or linux as a report-only copy): the Mac's nightly runs through plan's lists", () => {
    for (const [name, j] of Object.entries(wf.jobs))
      if ([j['runs-on']].flat().some((l) => /macOS|ARM64/.test(String(l)))) {
        expect(j.env?.CI_RUN_JOBS, name).not.toBe('check')
        expect(j.env?.CI_RUN_JOBS, name).not.toBe('linux')
      }
  })
  it('plan reads both variables and the ci job gets them (ci-runner.sh run reads them there); neither is read in a run script', () => {
    for (const name of ['plan', 'ci'])
      for (const v of ['CI_PUSH_MODE', 'CI_NIGHTLY_LANES'])
        expect(wf.jobs[name]?.env?.[v], `${name} ${v}`).toBe(`\${{ vars.${v} }}`)
    expect(lt.env?.CI_NIGHTLY_LANES).toBe('${{ vars.CI_NIGHTLY_LANES }}')
    // R1-5: the browser lane writes its start and end lines to lanes.log too, so it gets the switch as well
    expect(wf.jobs['browser-titan']?.env?.CI_NIGHTLY_LANES).toBe('${{ vars.CI_NIGHTLY_LANES }}')
    expect((wf.jobs.plan as Job & { outputs?: Record<string, string> }).outputs).toMatchObject({
      linux_titan: '${{ steps.plan.outputs.linux_titan }}',
      linux_titan_off: '${{ steps.plan.outputs.linux_titan_off }}',
    })
  })
  it("an offline lane is posted as not tested by a step of the ci job, after a cancel never, and the job is in close's reach", () => {
    const step = (wf.jobs.ci?.steps ?? []).find((s) => s.run === 'bash scripts/ci-runner.sh lane-offline')
    expect(step?.if).toContain("needs.plan.outputs.linux_titan_off != ''")
    expect(step?.if).toContain('!cancelled()')
    expect(step?.env?.CI_LANE_OFF_WHY).toBe('${{ needs.plan.outputs.linux_titan_off }}')
    const close = (wf.jobs.close?.steps ?? []).map((s) => s.run ?? '').join('\n')
    expect(close).toContain('.name == "linux-titan"')
  })
  it('the schedule lines are untouched: the nightly at 09:17 and the hostile nightly at 11:43 UTC, nothing else', () => {
    const on = wf.on as { schedule?: Array<{ cron: string }> }
    expect(on.schedule).toEqual([{ cron: '17 9 * * *' }, { cron: '43 11 * * *' }])
    expect(raw).toContain('cron: "17 9 * * *"')
  })
})
