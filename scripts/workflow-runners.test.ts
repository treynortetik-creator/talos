// gate-reads: .github/workflows/*
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const dir = join(here, '../.github/workflows')
const files = readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))

type Step = {
  uses?: string
  with?: Record<string, unknown>
}
type Job = {
  'runs-on'?: unknown
  needs?: string | string[]
  if?: string
  steps?: Step[]
  permissions?: Record<string, string>
}
type Workflow = { on?: unknown; jobs: Record<string, Job> }
// The repository has no YAML parser of its own; Bun's reads them.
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

it('keeps pull requests off private runners and away from credentials', () => {
  for (const [file, workflow] of Object.entries(workflows)) {
    const on = workflow.on
    const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {})
    expect(events, file).not.toContain('pull_request_target')
    if (!events.includes('pull_request')) continue
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name !== 'pr-hosted') {
        expect(skipsPullRequests(name, job), name).toBe(true)
        continue
      }
      expect(job['runs-on']).toMatch(/^(ubuntu|windows|macos)-/)
      expect(job.permissions).toEqual({ contents: 'read' })
      expect(JSON.stringify(job)).not.toMatch(/secrets\.|GH_TOKEN/)
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('actions/checkout@')) expect(step.with?.['persist-credentials']).toBe(false)
      }
    }
  }
})

it('pins build and release actions and keeps credentials out of checkouts', () => {
  for (const file of ['ci.yml', 'mod-canary.yml', 'silent-ci.yml', 'web-bundle-deploy.yml', 'web-bundle.yml']) {
    for (const job of Object.values(workflows[file]?.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (step.uses) expect(step.uses, file).toMatch(/@[0-9a-f]{40}$/)
        if (step.uses?.startsWith('actions/checkout@')) expect(step.with?.['persist-credentials'], file).toBe(false)
      }
    }
  }
})
