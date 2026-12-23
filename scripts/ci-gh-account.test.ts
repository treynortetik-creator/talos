// The GitHub account the scripts that run on a person's Mac read and write the repository as (scripts/ci-runner/gh-account.sh):
// the repository owner's login, chosen by name for each command, never gh's active account (a work login there made the 04:43
// hostile dispatch fail on 2026-11-19, "HTTP 404: workflow ci-runner.yml not found"). Against a fake gh that logs the token
// each call ran with: ci-runner.sh untested (and the Linux report), lead-inbox.sh, and scripts/ci-nightly.sh.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const hasJq = spawnSync('jq', ['--version']).status === 0
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const SHA = 'a'.repeat(40)

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'ci-gh-account-'))
  dirs.push(T)
  const r = join(T, 'r')
  const bin = join(T, 'bin')
  const cache = join(T, 'cache')
  for (const d of [bin, join(T, 'accounts'), join(r, 'scripts/ci-runner')]) mkdirSync(d, { recursive: true })
  for (const f of ['ci-runner.sh', 'ci-runner/alert.sh', 'ci-runner/gh-account.sh', 'lead-inbox.sh', 'ci-nightly.sh'])
    cpSync(join(here, f), join(r, 'scripts', f))
  // gh: logs "<GH_TOKEN or (active account)> <args>"; accounts/<user> is a login; fail-reads makes every api read fail;
  // fail-dispatch makes workflow run fail; old-gh: auth token has no --user
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
echo "\${GH_TOKEN:-(active account)} $*" >> "${T}/gh-calls"
if [ "$1 $2" = "auth token" ]; then
  if [ "$3" = --help ]; then [ -f "${T}/old-gh" ] || echo "  -u, --user string   The account"; i=0; while [ $i -lt 3000 ]; do echo "help line $i"; i=$((i+1)); done; exit 0; fi
  u=""; prev=""; for a in "$@"; do [ "$prev" = --user ] && u="$a"; prev="$a"; done
  [ -f "${T}/accounts/$u" ] && { cat "${T}/accounts/$u"; exit 0; }
  echo "no oauth token found for github.com account $u" >&2; exit 1
fi
[ "$1 $2" = "api user" ] && { echo work-login; exit 0; }
if [ "$1 $2" = "run list" ]; then
  case "$*" in *displayTitle*) [ -f "${T}/list-warn" ] && echo "warning: a new gh is out" >&2; [ -f "${T}/list-fail" ] && { echo "HTTP 502: Bad Gateway" >&2; exit 1; }; q=""; prev=""; for a in "$@"; do [ "$prev" = --jq ] && q="$a"; prev="$a"; done; [ -f "${T}/release-runs" ] && jq -r "$q" "${T}/release-runs"; exit 0 ;; esac
  [ -f "${T}/listed" ] && echo 1 || echo 0; exit 0; fi
if [ "$1 $2" = "workflow run" ]; then
  [ -f "${T}/hang" ] && sleep 30
  [ -f "${T}/fail-dispatch" ] && { echo "HTTP 404: workflow ci-runner.yml not found" >&2; exit 1; }
  echo "Created workflow_dispatch event for ci-runner.yml at main"; exit 0
fi
[ -f "${T}/fail-reads" ] && { [ -f "${T}/bin/gh-err" ] && echo "gh: HTTP 503: Unavailable" >&2 || echo "gh: HTTP 502: Bad Gateway" >&2; exit 1; }
case "$*" in
  *"commits?sha=main"*) printf '%s\\t2026-11-19T00:00:00Z\\n' "${SHA}" ;;
  *"/commits/"*"/status"*) printf 'local-ci/check\\tsuccess\\tpassed on ci-runner in 9s\\t2026-11-19T00:00:00Z\\n' ;;
esac
exit 0
`,
    { mode: 0o755 },
  )
  const login = (user: string, token: string) => writeFileSync(join(T, 'accounts', user), `${token}\n`)
  const flag = (name: string, on = true) =>
    on ? writeFileSync(join(T, name), '') : rmSync(join(T, name), { force: true })
  const run = (args: string[], env: Record<string, string> = {}) => {
    const p = spawnSync('bash', args, {
      cwd: r,
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: T,
        TALOS_CI_CACHE: cache,
        CI_REPO: 'owner/talos-app',
        CI_NIGHTLY_PAUSE_S: '0',
        ...env,
      },
      encoding: 'utf8',
    })
    return { code: p.status, out: p.stdout + p.stderr }
  }
  const calls = () => (existsSync(join(T, 'gh-calls')) ? readFileSync(join(T, 'gh-calls'), 'utf8') : '')
  const apiCalls = () =>
    calls()
      .split('\n')
      .filter((l) => / (api|workflow) /.test(l) && !l.includes(' api user'))
  const alerts = () =>
    existsSync(join(cache, 'alerts')) ? readdirSync(join(cache, 'alerts')).filter((f) => f.endsWith('.txt')) : []
  const alertText = () => alerts().map((f) => readFileSync(join(cache, 'alerts', f), 'utf8'))
  return { T, r, cache, login, flag, run, calls, apiCalls, alerts, alertText }
}

describe('ci-runner.sh untested (the watcher, every 10 minutes): the owner account, and an unreadable GitHub is an alert', () => {
  it('the token is never written down: not in the cache, its logs, error files or alerts', () => {
    const s = setup()
    s.login('owner', 'tok-owner-SECRET')
    s.flag('fail-reads')
    s.run(['scripts/ci-runner.sh', 'untested'], { CI_GH_READ_ALERT_AFTER_S: '0' })
    s.flag('fail-dispatch')
    s.run(['scripts/ci-nightly.sh', 'nightly'])
    s.run(['scripts/lead-inbox.sh', 'flush'])
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : [readFileSync(join(d, e.name), 'utf8')],
      )
    expect(walk(s.cache).length).toBeGreaterThan(3)
    expect(walk(s.cache).some((t) => t.includes('SECRET'))).toBe(false)
  })
})

describe('scripts/ci-nightly.sh: the nightly and hostile dispatch, as launchd runs it', () => {
  const logOf = (s: ReturnType<typeof setup>) => readFileSync(join(s.cache, 'logs/ci-nightly.log'), 'utf8')

  it('dispatches as the owner (not the active account), to the repository of CI_REPO, and logs one line', () => {
    const s = setup()
    s.login('owner', 'tok-owner')
    s.login('work-login', 'tok-work')
    const r = s.run(['scripts/ci-nightly.sh', 'hostile'])
    expect(r.code, r.out).toBe(0)
    const d = s
      .calls()
      .split('\n')
      .filter((l) => l.includes('workflow run'))
    expect(d).toEqual(['tok-owner workflow run ci-runner.yml --repo owner/talos-app --ref main -f nightly=hostile'])
    expect(logOf(s)).toMatch(/hostile: exit 0: Created workflow_dispatch event/)
    expect(s.alerts()).toEqual([])
  })
})
