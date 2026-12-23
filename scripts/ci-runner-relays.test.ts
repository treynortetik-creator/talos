// gate-reads: .github/workflows/ci-runner.yml
// ci-runner.sh relays: a relay that must run only five-green commits and runs one whose own statuses are not green is an ALERT (an ::error::
// line, an alert file for the lead, a non-zero exit); so is every error and warning of the check itself. A fake gh answers the deployments,
// statuses and runs APIs from files. The environment names here are neutral inventions: the real list is not in the repository.
// docs/CI-MACHINES.md, "The green branch".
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
const kills: Array<() => void> = []
afterAll(() => {
  for (const k of kills.splice(0)) k()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const BETA = 'beta-relay-1 / production'
const FIVE = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is no job any more (ad-hoc live runs, docs/CI-LOCAL.md)
const slug = (s: string) => s.replace(/[^A-Za-z0-9]/g, '_')
const sha = (n: number) => n.toString(16).padStart(40, '0')
const A = sha(1)
const B = sha(2)
const BOT = 'github-actions[bot]'

type Dep = { id: number; sha: string; state: string }

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'ci-relays-'))
  dirs.push(T)
  const r = join(T, 'r')
  const cache = join(T, 'cache')
  const bin = join(T, 'bin')
  for (const d of [
    bin,
    join(T, 'dep'),
    join(T, 'depstat'),
    join(T, 'status'),
    join(T, 'runs'),
    join(r, 'scripts/ci-runner'),
  ])
    mkdirSync(d, { recursive: true })
  for (const f of ['ci-runner.sh', 'ci-runner/green.sh', 'ci-runner/gh-account.sh', 'ci-runner/relays.sh'])
    cpSync(join(here, f), join(r, 'scripts', f))
  writeFileSync(join(T, 'runs', '77'), '77\n') // this job's own run
  // GitHub as `gh api` answers it with --jq applied. dep/<environment, non-alphanumerics as _>: "id<TAB>sha" rows, newest first;
  // dep/_all: the environment of every deployment of the repository; depstat/<id>: the newest status of a deployment (empty: none yet);
  // status/<sha>: the commit's statuses (context, state, description, creator, link), newest first; runs/<id>: "path event head_sha branch".
  // fail: every call fails; fail-deployments: the deployment reads fail; status/<sha>.fail and runs/<id>.fail: that read fails.
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
echo "$*" >> "${T}/gh-calls"
echo "\${GH_TOKEN:-(active account)} $*" >> "${T}/gh-tokens"
if [ "$1 $2" = "auth token" ]; then
  [ "$3" = --help ] && { [ -f "${T}/old-gh" ] || echo "  -u, --user string   The account to output the token for"; i=0; while [ $i -lt 4000 ]; do echo "  more help, line $i"; i=$((i+1)); done; exit 0; }
  u=""; prev=""; for a in "$@"; do [ "$prev" = --user ] && u="$a"; prev="$a"; done
  [ -n "$u" ] && [ -f "${T}/accounts/$u" ] && { cat "${T}/accounts/$u"; exit 0; }
  echo "no oauth token found for github.com account $u" >&2; exit 1
fi
[ "$1 $2" = "api user" ] && { echo active-login; exit 0; }
[ -f "${T}/fail" ] && { echo "gh: HTTP 403 for this read" >&2; exit 1; }
path=""; env=""
for a in "$@"; do case "$a" in repos/*) path="$a" ;; environment=*) env="\${a#environment=}" ;; esac; done
case "$path" in
  */deployments/*/statuses) id="\${path#*/deployments/}"; id="\${id%%/*}"; cat "${T}/depstat/$id" 2>/dev/null ;;
  */deployments)
    [ ! -f "${T}/fail-deployments" ] || { echo "gh: HTTP 403 for deployments" >&2; exit 1; }
    if [ -n "$env" ]; then s="$(printf '%s' "$env" | tr -c 'A-Za-z0-9\\n' '_')"; cat "${T}/dep/$s" 2>/dev/null; else cat "${T}/dep/_all" 2>/dev/null; fi ;;
  */commits/*/statuses*) s="\${path#*/commits/}"; s="\${s%%/statuses*}"; [ ! -f "${T}/status/$s.fail" ] || { echo "gh: HTTP 500 for statuses" >&2; exit 1; }; cat "${T}/status/$s" 2>/dev/null ;;
  */actions/runs/*) id="\${path#*/actions/runs/}"; [ ! -f "${T}/runs/$id.fail" ] || { echo "gh: HTTP 500 for a run" >&2; exit 1; }; cat "${T}/runs/$id" 2>/dev/null ;;
esac
exit 0
`,
    { mode: 0o755 },
  )
  // ssh -G for a host alias of github.com (a Mac with two logins), and nothing else
  writeFileSync(
    join(bin, 'ssh'),
    `#!/bin/sh
[ "$1" = -G ] || exit 1
[ "$2" = -- ] && shift
case "$2" in github-personal) echo "hostname github.com" ;; *) echo "hostname $2" ;; esac
`,
    { mode: 0o755 },
  )
  const allEnv: string[] = []
  const deploy = (env: string, deps: Dep[]) => {
    writeFileSync(join(T, 'dep', slug(env)), deps.map((d) => `${d.id}\t${d.sha}\n`).join(''))
    for (const d of deps) {
      writeFileSync(join(T, 'depstat', String(d.id)), d.state === '' ? '' : `${d.state}\n`)
      allEnv.push(env)
    }
    writeFileSync(join(T, 'dep', '_all'), allEnv.map((e) => `${e}\n`).join(''))
  }
  let run = 1000
  const desc = (st: string) => (st === 'success' ? 'passed on ci-runner in 9s' : `${st} on ci-runner`)
  // a commit's statuses, posted by a push run of ci-runner.yml of that very commit on main (what the trust rules want)
  const statuses = (s: string, rows: { job: string; state: string; creator?: string }[]) => {
    const id = ++run
    writeFileSync(
      join(T, 'status', s),
      rows
        .map(
          (x) =>
            `local-ci/${x.job}\t${x.state}\t${desc(x.state)}\t${x.creator ?? BOT}\thttps://github.com/owner/talos-app/actions/runs/${id}/attempts/1#lemnos\n`,
        )
        .join(''),
    )
    writeFileSync(join(T, 'runs', String(id)), `.github/workflows/ci-runner.yml\tpush\t${s}\tmain\n`)
    return id
  }
  const five = (s: string, over: Record<string, string> = {}) =>
    statuses(
      s,
      FIVE.map((job) => ({ job, state: over[job] ?? 'success' })),
    )
  const cfg = { list: '', hand: '' }
  const lists = (relays: string, hand = '') => {
    cfg.list = relays
    cfg.hand = hand
  }
  const go = (extra: Record<string, string> = {}) => {
    const p = spawnSync('bash', ['scripts/ci-runner.sh', 'relays'], {
      cwd: r,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: T,
        TALOS_CI_CACHE: cache,
        GITHUB_REPOSITORY: 'owner/talos-app',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '77',
        GH_TOKEN: 't',
        CI_RELAY_DEPLOYS: cfg.list,
        CI_RELAY_HAND_DEPLOYS: cfg.hand,
        ...extra,
      },
      encoding: 'utf8',
    })
    return { code: p.status, out: p.stdout + p.stderr }
  }
  const tsv = () => {
    const f = join(cache, 'logs/relays.tsv')
    return existsSync(f)
      ? readFileSync(f, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => l.split('\t'))
      : []
  }
  const alerts = () =>
    existsSync(join(cache, 'alerts')) ? readdirSync(join(cache, 'alerts')).filter((f) => f.endsWith('.txt')) : []
  const readAlert = (f: string) => readFileSync(join(cache, 'alerts', f), 'utf8')
  const ghCalls = () => (existsSync(join(T, 'gh-calls')) ? readFileSync(join(T, 'gh-calls'), 'utf8') : '')
  // "<the GH_TOKEN a call ran with> <its arguments>" lines
  const ghTokens = () => (existsSync(join(T, 'gh-tokens')) ? readFileSync(join(T, 'gh-tokens'), 'utf8') : '')
  /** gh on this machine is logged in to `user`, whose token is `token` */
  const login = (user: string, token: string) => {
    mkdirSync(join(T, 'accounts'), { recursive: true })
    writeFileSync(join(T, 'accounts', user), `${token}\n`)
  }
  const one = (env = BETA, mode = 'green') => lists(`${env}\t${mode}\n`)
  return { T, deploy, statuses, five, lists, one, run: go, tsv, alerts, readAlert, ghCalls, ghTokens, login, r, cache }
}
const ok = (id: number, s: string): Dep => ({ id, sha: s, state: 'success' })

describe('ci-runner.sh relays: a green-only relay must run a commit whose own five statuses are green', () => {
  it('a beta relay on a five-green commit is ok, and nothing is alerted', () => {
    const s = setup()
    s.five(A)
    s.deploy(BETA, [ok(11, A)])
    s.one()
    const r = s.run()
    expect(r.code, r.out).toBe(0)
    expect(r.out).toContain(`${BETA} runs ${A.slice(0, 7)}`)
    expect(r.out).toContain('its own five statuses read green: ok')
    expect(r.out).not.toContain('::error::')
    expect(s.alerts()).toEqual([])
    expect(s.ghCalls()).not.toContain('git/ref') // no branch is read: green's tip does not matter
  })

  it('a commit whose statuses are red is an ALERT: ::error::, an alert file naming everything, exit non-zero', () => {
    const s = setup()
    s.five(A, { mod: 'failure' })
    s.deploy(BETA, [ok(11, A)])
    s.one()
    const r = s.run()
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toContain(`::error::ci-runner: relays: ${BETA} runs ${A.slice(0, 7)}`)
    const files = s.alerts()
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(new RegExp(`^\\d+-${A.slice(0, 7)}-relay-not-green\\.txt$`))
    const text = s.readAlert(files[0] as string)
    for (const want of [BETA, A, 'red', 'roll back', 'hand-deploy list']) expect(text, want).toContain(want)
    expect(s.tsv()).toHaveLength(1)
    expect(s.tsv()[0]?.slice(1, 4)).toEqual([BETA, A, 'red'])
    expect(s.tsv()[0]?.[4]).toMatch(/^ALERT/)
  })

  it.each([
    ['pending', { check: 'pending' }],
    ['skipped', { check: 'success', mod: 'error' }],
  ])('statuses that read %s are never ok', (_n, over) => {
    const s = setup()
    s.five(A, over)
    s.deploy(BETA, [ok(11, A)])
    s.one()
    const r = s.run()
    expect(r.code, r.out).not.toBe(0)
    expect(r.out).toContain('::error::')
    expect(s.alerts()).toHaveLength(1)
  })

  it('statuses for only some of the five (partial), or none at all, are never ok', () => {
    const s = setup()
    s.statuses(A, [{ job: 'check', state: 'success' }])
    s.deploy(BETA, [ok(11, A)])
    s.one()
    expect(s.run().code).not.toBe(0)
    const s2 = setup()
    s2.deploy(BETA, [ok(11, B)])
    s2.one()
    expect(s2.run().code).not.toBe(0)
    expect(s2.alerts()).toHaveLength(1)
  })

  it('five greens not posted by the workflow bot are untrusted: not ok, and the line says they were ignored', () => {
    const s = setup()
    s.statuses(
      A,
      FIVE.map((job) => ({ job, state: 'success', creator: 'someone-else' })),
    )
    s.deploy(BETA, [ok(11, A)])
    s.one()
    const r = s.run()
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('relays: ignored an untrusted status')
    expect(s.alerts()).toHaveLength(1)
  })

  it('statuses that cannot be read are an ERROR (an alert of its own kind), never ok and never "not green"', () => {
    const s = setup()
    s.five(A)
    writeFileSync(join(s.T, 'status', `${A}.fail`), '')
    s.deploy(BETA, [ok(11, A)])
    s.one()
    const r = s.run()
    expect(r.code).not.toBe(0)
    expect(r.out).toContain(
      `::error::ci-runner: relays: ${BETA} runs ${A.slice(0, 7)} and its statuses cannot be judged`,
    )
    expect(r.out).toContain('HTTP 500')
    expect(r.out).not.toMatch(/: ok/)
    expect(s.tsv()[0]?.[4]).toMatch(/^error/)
    const files = s.alerts()
    expect(files).toHaveLength(1)
    expect(files[0]).toMatch(/-relay-error\.txt$/)
  })
})

describe('where the check runs', () => {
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
  itRunnerYml(
    'a relays job after green on every push run of main: read-only token, the lists from repository variables, green untouched',
    () => {
      const j = jobs()
      const rel = j.relays as Job
      expect(rel.needs).toEqual(['green']) // after the move, never before it
      expect(rel.if).toContain("github.event_name == 'push'")
      expect(rel.if).toContain("github.ref == 'refs/heads/main'")
      expect(rel.if).toContain('!cancelled()') // it runs when green failed or stood aside: a hand deploy is checked regardless
      expect(rel.permissions).toEqual({ contents: 'read', deployments: 'read', statuses: 'read', actions: 'read' })
      for (const p of Object.values(rel.permissions ?? {})) expect(p).toBe('read')
      expect(j.green?.permissions).toEqual({ contents: 'write', statuses: 'read', actions: 'read' }) // not widened
      const runs = rel.steps.filter((s) => s.run && s.id !== 'runner-disk').map((s) => s.run)
      expect(runs).toEqual(['bash scripts/ci-runner.sh relays'])
      const body = JSON.stringify(rel.steps)
      expect(body).toContain('vars.CI_RELAY_DEPLOYS')
      expect(body).toContain('vars.CI_RELAY_HAND_DEPLOYS')
      expect(body).not.toContain('ci-local.sh')
      expect(JSON.stringify(rel)).not.toContain('continue-on-error') // a failing check is a failed step, visible
      expect(j.green?.needs).toEqual(['plan', 'ci']) // green waits for nothing of relays: it can never block the move
      expect(j.close?.needs).toContain('relays')
    },
  )
})
