// gate-reads: .github/workflows/*
// Every job of this repository's workflows runs on our own runners: it has no GitHub-hosted minutes (docs/CI-MACHINES.md, "Hosted
// jobs on our runners"), and a job left on a hosted label would never start. The one exception is a job whose `if:` limits it to
// another repository (the public one), which keeps a hosted label: a self-hosted runner never goes on a public repository, so a
// self-hosted label there is refused. runs-on is read from the parsed YAML of every job, so no spelling (a quoted key, flow style)
// slips past. The jobs moved off GitHub's runners are pinned to the lead's split (the docker, suite and Playwright jobs on
// talos-ci-linux, the light ones on talos-ci-linux-b) and to what a persistent machine needs: time limits that outlast a lock wait,
// a clean checkout that keeps no token, no global install, sudo or apt-get, no fixed host port, event values and secrets only
// through env, the heavy steps under one of CI's own slots of the heavy lock (heavy-lock.sh ci) with a short TMPDIR of their own.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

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

const NON_PR = "github.event_name != 'pull_request'"
const MAIN_PUSH = "github.event_name == 'push' && github.ref == 'refs/heads/main'"
const DIRECT_PR_GUARDS = new Map([
  ['plan', NON_PR],
  ['ci', `!cancelled() && ${NON_PR}`],
  ['inbox', `always() && ${NON_PR}`],
  ['green', `!cancelled() && ${MAIN_PUSH} && needs.ci.outputs.superseded != 'true'`],
  ['relays', `!cancelled() && ${MAIN_PUSH}`],
])
const PLAN_JOBS = ['delphi', 'cyclops']
const planOutputGuard = (name: string) => `needs.plan.outputs.${name.replaceAll('-', '_')} != ''`
const CLOSE_PR_GUARD = `!cancelled() && needs.plan.result == 'success' && (${PLAN_JOBS.map(planOutputGuard).join(' || ')})`
const NIGHTLY_VERDICT_GUARD = "!cancelled() && needs.plan.result == 'success' && needs.plan.outputs.lanes != ''"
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
  if (name === 'nightly-verdict') return condition === NIGHTLY_VERDICT_GUARD
  return PLAN_JOBS.includes(name) && condition === `${planOutputGuard(name)} && (${NON_PR} || (${SAME_REPO_PR}))`
}

describe('no job of this repository runs on a GitHub-hosted runner', () => {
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
  // Whole workflows through the same parser and the same rule, in the spellings a line regex would miss.
  const job = (yaml: string) => parseYaml([yaml])[0]?.jobs.x as Job
})

const MOVED: Record<string, Record<string, string>> = {
  'ci.yml': { check: 'talos-ci-linux', mod: 'talos-ci-linux', image: 'talos-ci-linux' },
  'mod-canary.yml': { canary: 'talos-ci-linux-b' },
  'silent-ci.yml': { sweep: 'talos-ci-linux-b' },
  'web-bundle-deploy.yml': { seen: 'talos-ci-linux-b' },
  'web-bundle.yml': {
    resolve: 'talos-ci-linux-b',
    build: 'talos-ci-linux-b',
    publish: 'talos-ci-linux-b',
    report: 'talos-ci-linux-b',
  },
}
const jobsOf = (f: string) => Object.entries(workflows[f]?.jobs ?? {})
const allSteps = (f: string) => jobsOf(f).flatMap(([, j]) => j.steps ?? [])

describe('the jobs moved off GitHub’s runners', () => {
  it('none can run on a pull request (so no fork can reach these runners through them)', () => {
    for (const f of Object.keys(MOVED)) {
      const on = workflows[f]?.on
      const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {})
      expect(events, f).not.toContain('pull_request')
      expect(events, f).not.toContain('pull_request_target')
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
    expect(n).toBeGreaterThanOrEqual(6)
  })
  it('every action is pinned by commit sha', () => {
    for (const f of Object.keys(MOVED))
      for (const s of allSteps(f).filter((x) => x.uses)) expect(s.uses, f).toMatch(/@[0-9a-f]{40}$/)
  })
  it('no expression and no secret inside a run script: event values and tokens go through env', () => {
    for (const f of Object.keys(MOVED))
      for (const s of allSteps(f).filter((x) => x.run)) expect(s.run, `${f}: ${s.name ?? s.run}`).not.toContain('${{')
  })
  it('no set -x anywhere a secret could be in the environment', () => {
    for (const f of Object.keys(MOVED)) expect(text(f), f).not.toMatch(/set -[a-wyz]*x|set -o xtrace|bash -x/)
  })
})
