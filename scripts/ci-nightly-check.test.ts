// ci-runner.sh nightly-check: the 07:00 check that tonight's nightly and hostile dispatches (scripts/ci-nightly.sh, one line each in
// logs/ci-nightly.log) did report a result. A dispatch that went out and posted nothing is ONE message for the lead per kind and
// morning, in alerts/ (ci-alerts.sh watch passes it on). A fake gh and a fake clock (CI_NIGHTLY_CHECK_NOW); never the real GitHub.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'ci-runner.sh')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const pad = (n: number) => String(n).padStart(2, '0')
const stamp = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
const URL = (id: number | string) => `https://github.com/owner/talos-app/actions/runs/${id}`

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'nightly-check-'))
  dirs.push(T)
  const cache = join(T, 'cache')
  const bin = join(T, 'bin')
  for (const d of [join(cache, 'logs'), bin, join(T, 'runs'), join(T, 'statuses')]) mkdirSync(d, { recursive: true })
  // gh: a run's "head<TAB>status<TAB>conclusion" from runs/<id>, a commit's "context<TAB>state<TAB>link" rows from statuses/<sha>;
  // every call is written to calls; GH_FAIL=1 is GitHub unreadable
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/bash
echo "$*" >> "${T}/calls"
if [ "$1 $2" = "variable get" ]; then # the repository variable: ${T}/var (its value), none = HTTP 404, GH_VAR_FAIL = unreadable
  [ -z "$GH_VAR_FAIL" ] || { echo "HTTP 502: bad gateway" >&2; exit 1; }
  [ -f "${T}/var" ] || { echo "HTTP 404: Not Found (variable)" >&2; exit 1; }
  cat "${T}/var"; exit 0
fi
[ -z "$GH_FAIL" ] || { echo "HTTP 502" >&2; exit 1; }
case "$*" in
  "run list"*) cat "${T}/runs.tsv" 2>/dev/null; exit 0 ;; # createdAt<TAB>event rows of ci-runner.yml's runs
  *"/statuses"*) sha=$(echo "$*" | sed -n 's|.*commits/\\([0-9a-f]*\\)/statuses.*|\\1|p'); cat "${T}/statuses/$sha" 2>/dev/null; exit 0 ;;
  *actions/runs/[0-9]*) id=$(echo "$*" | sed -n 's|.*actions/runs/\\([0-9]*\\).*|\\1|p'); cat "${T}/runs/$id" 2>/dev/null || { echo "HTTP 404: Not Found" >&2; exit 1; } ;;
esac
`,
    { mode: 0o755 },
  )
  chmodSync(join(bin, 'gh'), 0o755)
  const at = new Date()
  at.setHours(8, 0, 0, 0) // this morning, 08:00 local
  const morning = at
  const at7 = (h: number, m: number, s = 0) => {
    const d = new Date(morning)
    d.setHours(h, m, s, 0)
    return d
  }
  const yesterday = (h: number, m: number) => {
    const d = at7(h, m)
    d.setDate(d.getDate() - 1)
    return d
  }
  const log = (...lines: string[]) => writeFileSync(join(cache, 'logs/ci-nightly.log'), `${lines.join('\n')}\n`)
  const runRow = (id: number, head: string, status: string, conclusion = 'success') =>
    writeFileSync(join(T, 'runs', String(id)), `${head}\t${status}\t${conclusion}\n`)
  const statuses = (head: string, rows: string[][]) =>
    writeFileSync(join(T, 'statuses', head), `${rows.map((r) => r.join('\t')).join('\n')}\n`)
  const check = (now: Date = morning, extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [script, 'nightly-check'], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: T,
        TALOS_CI_CACHE: cache,
        GITHUB_REPOSITORY: 'owner/talos-app',
        GH_TOKEN: 't',
        CI_NIGHTLY_CHECK_NOW: String(Math.floor(now.getTime() / 1000)),
        ...extra,
      },
      encoding: 'utf8',
    })
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const alerts = () => {
    const d = join(cache, 'alerts')
    return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('-unreported.txt')) : []
  }
  const alertText = (f: string) => readFileSync(join(cache, 'alerts', f), 'utf8')
  const calls = () => (existsSync(join(T, 'calls')) ? readFileSync(join(T, 'calls'), 'utf8') : '')
  const variable = (v: string) => writeFileSync(join(T, 'var'), `${v}\n`)
  // the runs ci-runner.yml lists: createdAt, event, displayTitle (a run's kind is in its title, "CI runner nightly=<kind>")
  const listed = (...rows: Array<[Date, string, string?]>) =>
    writeFileSync(
      join(T, 'runs.tsv'),
      `${rows.map(([d, e, t]) => `${d.toISOString().replace(/\.\d+Z$/, 'Z')}\t${e}\t${t ?? 'CI runner'}`).join('\n')}\n`,
    )
  const noRunAlerts = () => {
    const d = join(cache, 'alerts')
    return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('-norun.txt')) : []
  }
  return {
    T,
    cache,
    morning,
    log,
    listed,
    noRunAlerts,
    runRow,
    statuses,
    check,
    alerts,
    alertText,
    calls,
    at7,
    yesterday,
    variable,
  }
}
const HEAD = 'c'.repeat(40)

describe('ci-runner.sh nightly-check', () => {
  it('a dispatch that posted no result by 07:00 is ONE message naming the kind, the dispatch time and the run id', () => {
    const s = setup()
    s.log(
      `${stamp(s.at7(2, 17, 9))} nightly: exit 0: ${URL(11)}`,
      `${stamp(s.at7(4, 43, 7))} hostile: exit 0: ${URL(22)}`,
    )
    s.runRow(11, HEAD, 'completed', 'success') // it skipped itself: finished, posted nothing
    s.runRow(22, HEAD, 'completed', 'success')
    s.statuses(HEAD, [['hostile-ci/check', 'success', `${URL(22)}/attempts/1#lemnos`]])
    const r = s.check()
    expect(r.code, r.err).toBe(0)
    const files = s.alerts()
    expect(files).toHaveLength(1) // the hostile run reported; only the nightly did not
    const text = s.alertText(files[0])
    expect(text).toContain('the nightly run dispatched at')
    expect(text).toContain(stamp(s.at7(2, 17, 9)).slice(0, 16)) // date and HH:MM
    expect(text).toContain('run 11')
    expect(text).toContain(URL(11))
    expect(text).toContain('completed/success')
    expect(text.trim().split('\n')).toHaveLength(1) // one line: the watcher prints the first
  })
})
