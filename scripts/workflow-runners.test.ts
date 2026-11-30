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
  if (hosted) return `a GitHub-hosted label (${hosted})`
  if (!Array.isArray(r) || labels[0] !== 'self-hosted')
    return `not a list that starts with self-hosted (${JSON.stringify(r)})`
  return null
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
  it('no fixed host port and no docker prune; every docker name is this run’s own; no docker login', () => {
    for (const f of Object.keys(MOVED)) {
      const t = text(f)
      expect(t, f).not.toMatch(/-p \d+:\d+|--publish \d+:\d+|localhost:8080/)
      expect(t, f).not.toMatch(/docker (system|image|container|builder) prune|docker rmi -f \$\(/)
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
