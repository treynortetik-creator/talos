// gate-reads: .github/workflows/ci-runner.yml
// scripts/ci-nightly-watchdog.sh: the machine-side check (02:45 for the nightly, 05:10 for the hostile nightly) that the night has a run
// of its kind, and dispatches one when it has none. A fake gh and a fake clock (CI_NIGHTLY_WATCHDOG_NOW); never the real GitHub.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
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
const script = join(here, 'ci-nightly-watchdog.sh')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const pad = (n: number) => String(n).padStart(2, '0')
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const iso = (d: Date) => d.toISOString().replace(/\.\d+Z$/, 'Z')

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'nightly-watchdog-'))
  dirs.push(T)
  const cache = join(T, 'cache')
  const bin = join(T, 'bin')
  for (const d of [join(cache, 'logs'), bin]) mkdirSync(d, { recursive: true })
  // gh: "run list" prints runs.tsv (createdAt, event, displayTitle rows; GH_LIST_FAIL is GitHub unreadable); "workflow run" is a
  // dispatch (GH_RUN_FAIL refuses it; GH_RUN_SLOW_S makes it take that long); every call goes to calls
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/bash
echo "$*" >> "${T}/calls"
case "$1 $2" in
  "run list") case "$*" in *databaseId*) cat "${T}/release-url" 2>/dev/null; exit 0 ;; esac # ci-nightly.sh's look for a release run: ${T}/release-url, else none
    [ -z "$GH_LIST_FAIL" ] || { echo "HTTP 502: bad gateway" >&2; exit 1; }; cat "${T}/runs.tsv" 2>/dev/null; exit 0 ;;
  "workflow run") [ -z "$GH_RUN_FAIL" ] || { echo "HTTP 404: workflow ci-runner.yml not found" >&2; exit 1; }
    [ -z "$GH_RUN_SLOW_S" ] || sleep "$GH_RUN_SLOW_S"
    echo "https://github.com/owner/talos-app/actions/runs/777"; exit 0 ;;
esac
exit 0
`,
    { mode: 0o755 },
  )
  chmodSync(join(bin, 'gh'), 0o755)
  const at = (h: number, m: number, back = 0) => {
    const d = new Date()
    d.setHours(h, m, 0, 0)
    d.setDate(d.getDate() - back)
    return d
  }
  const runs = (...rows: Array<[Date, string, string?]>) =>
    writeFileSync(
      join(T, 'runs.tsv'),
      `${rows.map(([d, e, t]) => `${iso(d)}\t${e}\t${t ?? 'CI runner'}`).join('\n')}\n`,
    )
  const env = (now: Date, extra: Record<string, string> = {}) => ({
    PATH: `${bin}:${process.env.PATH}`,
    HOME: T,
    TALOS_CI_CACHE: cache,
    CI_REPO: 'owner/talos-app',
    GH_TOKEN: 't',
    CI_NIGHTLY_TRIES: '1',
    CI_NIGHTLY_PAUSE_S: '0',
    CI_NIGHTLY_WATCHDOG_NOW: String(Math.floor(now.getTime() / 1000)),
    ...extra,
  })
  const run = (kind: string, now: Date, extra: Record<string, string> = {}, sc = script) => {
    const r = spawnSync('bash', [sc, kind], { env: env(now, extra), encoding: 'utf8', timeout: 60_000 })
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const start = (sc: string, kind: string, now: Date, extra: Record<string, string> = {}) =>
    new Promise<number | null>((res) => {
      const c: ChildProcess = spawn('bash', [sc, kind], { env: env(now, extra), stdio: 'ignore' })
      c.on('exit', (code) => res(code))
    })
  const alerts = () => {
    const d = join(cache, 'alerts')
    return existsSync(d)
      ? readdirSync(d)
          .filter((f) => f.endsWith('.txt'))
          .map((f) => readFileSync(join(d, f), 'utf8'))
      : []
  }
  const calls = () => (existsSync(join(T, 'calls')) ? readFileSync(join(T, 'calls'), 'utf8') : '')
  const dispatches = () =>
    calls()
      .split('\n')
      .filter((l) => l.startsWith('workflow run'))
  const lock = (kind: string, d: Date) => join(cache, 'nightly-dispatch-lock', `${kind}-${day(d)}`)
  return { T, cache, runs, run, start, alerts, calls, dispatches, at, lock }
}

describe('ci-nightly-watchdog.sh', () => {
  it('no run tonight: dispatches nightly=<kind> on main and leaves an alert for the lead', () => {
    for (const [kind, h, m] of [
      ['nightly', 2, 45],
      ['hostile', 5, 10],
    ] as const) {
      const s = setup()
      s.runs() // an empty list: GitHub dropped the schedule
      const r = s.run(kind, s.at(h, m))
      expect(r.code, r.err).toBe(0)
      expect(s.dispatches()).toHaveLength(1)
      expect(s.dispatches()[0]).toContain('ci-runner.yml')
      expect(s.dispatches()[0]).toContain('--ref main')
      expect(s.dispatches()[0]).toContain(`nightly=${kind}`)
      const a = s.alerts()
      expect(a).toHaveLength(1)
      expect(a[0]).toContain(kind)
      expect(a[0]).toContain('no ')
      expect(a[0]).toContain('dispatched')
    }
  })
})
