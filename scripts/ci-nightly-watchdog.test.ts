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
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'ci-nightly-watchdog.sh')
const nightlyScript = join(here, 'ci-nightly.sh')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const pad = (n: number) => String(n).padStart(2, '0')
const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const iso = (d: Date) => d.toISOString().replace(/\.\d+Z$/, 'Z')
const title = (kind: string) => `CI runner nightly=${kind}`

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

  it('a run titled for its kind tonight (queued, going or done; schedule or dispatch) is the run: nothing dispatched, nothing said', () => {
    for (const event of ['workflow_dispatch', 'schedule']) {
      const s = setup()
      s.runs([s.at(2, 17), event, title('nightly')])
      const r = s.run('nightly', s.at(2, 45))
      expect(r.code, r.err).toBe(0)
      expect(s.dispatches()).toEqual([])
      expect(s.alerts()).toEqual([])
    }
  })

  it('R1-1: other dispatches, pushes, branch runs and last evening’s run are no run: a 23:00 dispatch of a branch still gets the nightly dispatched', () => {
    // the real night of 2026-12-07 had eight dispatches (branches, deploys, redispatches), none of them the nightly
    const s = setup()
    s.runs(
      [s.at(23, 0, 1), 'workflow_dispatch', 'CI runner'],
      [s.at(23, 30, 1), 'workflow_dispatch', 'CI runner'],
      [s.at(0, 40), 'workflow_dispatch', 'CI runner'],
      [s.at(1, 0), 'push', 'Land a thing'],
      [s.at(2, 0), 'pull_request', 'A PR'],
      [s.at(2, 5), 'workflow_dispatch', 'a title that mentions nightly=nightly'],
      [s.at(2, 6), 'push', 'CI runner nightly=nightly'], // a push whose commit message is the title is a push
      [s.at(21, 30, 1), 'schedule', title('nightly')], // last evening, before 22:00
    )
    expect(s.run('nightly', s.at(2, 45)).code).toBe(0)
    expect(s.dispatches()).toHaveLength(1)
    expect(s.alerts()).toHaveLength(1)
  })

  it('one kind never covers the other: a hostile run does not cover a missing nightly, and the nightly does not cover a missing hostile', () => {
    const s = setup()
    s.runs([s.at(2, 17), 'workflow_dispatch', title('hostile')])
    expect(s.run('nightly', s.at(2, 45)).code).toBe(0)
    expect(s.dispatches()).toHaveLength(1)
    expect(s.dispatches()[0]).toContain('nightly=nightly')
    const t = setup()
    t.runs([t.at(2, 17), 'workflow_dispatch', title('nightly')])
    expect(t.run('hostile', t.at(5, 10)).code).toBe(0)
    expect(t.dispatches()).toHaveLength(1)
    expect(t.dispatches()[0]).toContain('nightly=hostile')
    const u = setup()
    u.runs([u.at(2, 17), 'workflow_dispatch', title('nightly')], [u.at(4, 43), 'workflow_dispatch', title('hostile')])
    expect(u.run('hostile', u.at(5, 10)).code).toBe(0)
    expect(u.dispatches()).toEqual([])
  })

  it('its own kind’s log line or dispatch marker is a run, even when GitHub lists none', () => {
    const s = setup()
    s.runs()
    mkdirSync(join(s.cache, 'nightly-dispatch'), { recursive: true })
    writeFileSync(join(s.cache, 'nightly-dispatch', `hostile-${day(s.at(5, 10))}`), '')
    expect(s.run('hostile', s.at(5, 10)).code).toBe(0)
    expect(s.dispatches()).toEqual([])
    const t = setup()
    t.runs()
    const d = day(t.at(2, 45))
    writeFileSync(
      join(t.cache, 'logs', 'ci-nightly.log'),
      `${d} 02:17:07 nightly: exit 0: https://github.com/o/r/actions/runs/5\n`,
    )
    expect(t.run('nightly', t.at(2, 45)).code).toBe(0)
    expect(t.dispatches()).toEqual([])
    // the other kind's line is not this kind's
    expect(t.run('hostile', t.at(5, 10)).code).toBe(0)
    expect(t.dispatches()).toHaveLength(1)
  })

  it('gh cannot list the runs: an alert, exit 1, no crash and no blind dispatch', () => {
    const s = setup()
    const r = s.run('nightly', s.at(2, 45), { GH_LIST_FAIL: '1' })
    expect(r.code).toBe(1)
    expect(s.dispatches()).toEqual([])
    const a = s.alerts()
    expect(a).toHaveLength(1)
    expect(a[0]).toContain('could not')
    expect(a[0]).toContain('502')
  })

  it('the dispatch itself fails: the lead hears that no run exists and that the dispatch failed, exit 1', () => {
    const s = setup()
    s.runs()
    const r = s.run('nightly', s.at(2, 45), { GH_RUN_FAIL: '1' })
    expect(r.code).toBe(1)
    const text = s.alerts().join('\n')
    expect(text).toContain('no nightly run')
    expect(text).toContain('not found')
  })

  it('no gh login for the owner: an alert, never a crash', () => {
    const s = setup()
    s.runs()
    const r = s.run('nightly', s.at(2, 45), { GH_TOKEN: '', CI_GH_USER: 'nobody' })
    expect(r.code).toBe(1)
    expect(s.alerts().join('\n')).toMatch(/nightly/)
  })

  it('says it once per kind and night: a second check after the dispatch adds no alert and no dispatch', () => {
    const s = setup()
    s.runs()
    s.run('nightly', s.at(2, 45))
    s.run('nightly', s.at(2, 50))
    expect(s.alerts()).toHaveLength(1)
    expect(s.dispatches()).toHaveLength(1)
  })

  it('a checkout or script that is gone: the alert path still fires (the scripts missing next to it, and a usage error)', () => {
    const s = setup()
    s.runs()
    // the watchdog copied alone, its siblings missing: it says so instead of dying silently
    const lone = join(s.T, 'lone')
    mkdirSync(lone, { recursive: true })
    writeFileSync(join(lone, 'ci-nightly-watchdog.sh'), readFileSync(script))
    const r = s.run('nightly', s.at(2, 45), {}, join(lone, 'ci-nightly-watchdog.sh'))
    expect(r.code).toBe(1)
    expect(s.dispatches()).toEqual([])
    expect(s.alerts().join('\n')).toContain('missing')
    expect(s.run('weekly', s.at(2, 45)).code).toBe(64)
  })
})

describe('the lock the dispatch and its watchdog share (R1-2)', () => {
  it('the watchdog does nothing while a live process holds the lock; the lock is released after a dispatch', () => {
    const s = setup()
    s.runs()
    const now = s.at(2, 45)
    mkdirSync(s.lock('nightly', now), { recursive: true })
    writeFileSync(join(s.lock('nightly', now), 'pid'), `${process.pid}\n`) // this test process: alive
    const r = s.run('nightly', now)
    expect(r.code, r.err).toBe(0)
    expect(s.dispatches()).toEqual([])
    expect(s.alerts()).toEqual([])
    rmSync(s.lock('nightly', now), { recursive: true })
    expect(s.run('nightly', now).code).toBe(0)
    expect(s.dispatches()).toHaveLength(1)
    expect(existsSync(s.lock('nightly', now))).toBe(false) // released
  })

  it('a lock whose holder is gone, or that is hours old, is taken over', () => {
    const s = setup()
    s.runs()
    const now = s.at(2, 45)
    mkdirSync(s.lock('nightly', now), { recursive: true })
    writeFileSync(join(s.lock('nightly', now), 'pid'), '999999\n') // no such process
    expect(s.run('nightly', now).code).toBe(0)
    expect(s.dispatches()).toHaveLength(1)
    const t = setup()
    t.runs()
    mkdirSync(t.lock('hostile', t.at(5, 10)), { recursive: true })
    writeFileSync(join(t.lock('hostile', t.at(5, 10)), 'pid'), `${process.pid}\n`)
    const old = new Date(Date.now() - 3 * 3600 * 1000)
    utimesSync(t.lock('hostile', t.at(5, 10)), old, old)
    expect(t.run('hostile', t.at(5, 10)).code).toBe(0)
    expect(t.dispatches()).toHaveLength(1)
  })

  it('ci-nightly.sh skips while the lock is held, and when tonight’s line or marker is already there; it never dispatches twice', () => {
    const s = setup()
    const now = s.at(2, 17)
    mkdirSync(s.lock('nightly', now), { recursive: true })
    writeFileSync(join(s.lock('nightly', now), 'pid'), `${process.pid}\n`)
    expect(s.run('nightly', now, {}, nightlyScript).code).toBe(0)
    expect(s.dispatches()).toEqual([])
    rmSync(s.lock('nightly', now), { recursive: true })
    expect(s.run('nightly', now, {}, nightlyScript).code).toBe(0)
    expect(s.dispatches()).toHaveLength(1)
    expect(s.run('nightly', now, {}, nightlyScript).code).toBe(0) // the log line of the first now stands
    expect(s.dispatches()).toHaveLength(1)
    const t = setup()
    mkdirSync(join(t.cache, 'nightly-dispatch'), { recursive: true })
    writeFileSync(join(t.cache, 'nightly-dispatch', `hostile-${day(t.at(4, 43))}`), '')
    expect(t.run('hostile', t.at(4, 43), {}, nightlyScript).code).toBe(0)
    expect(t.dispatches()).toEqual([])
  })

  it('woken together, the dispatch and the watchdog of a kind make ONE dispatch', async () => {
    const s = setup()
    s.runs()
    const now = s.at(2, 45)
    const slow = { GH_RUN_SLOW_S: '2' } // the dispatch takes a moment, as a real one does after a wake
    const codes = await Promise.all([
      s.start(nightlyScript, 'nightly', now, slow),
      s.start(script, 'nightly', now, slow),
      s.start(nightlyScript, 'nightly', now, slow),
    ])
    expect(codes).toEqual([0, 0, 0])
    expect(s.dispatches()).toHaveLength(1)
    expect(existsSync(s.lock('nightly', now))).toBe(false)
  })
})

describe('ci-nightly-watchdog.sh: a night that stood aside for a release run', () => {
  it('its own call of ci-nightly.sh stands aside for a release run: said, never "dispatched", no alert', () => {
    const s = setup()
    s.runs() // no run tonight, so the watchdog calls ci-nightly.sh
    writeFileSync(join(s.T, 'release-url'), 'https://github.com/owner/talos-app/actions/runs/4242\n')
    const now = s.at(2, 45)
    const r = s.run('nightly', now)
    expect(r.code, r.err).toBe(0)
    expect(s.dispatches()).toEqual([])
    expect(s.alerts()).toEqual([])
    const log = readFileSync(join(s.cache, 'logs/ci-nightly.log'), 'utf8')
    expect(log).toContain('stood aside')
    expect(log).not.toContain('dispatched it')
  })

  it('has no run on purpose: no dispatch and no alert, whatever GitHub lists', () => {
    const s = setup()
    s.runs()
    const now = s.at(2, 45)
    mkdirSync(join(s.cache, 'nightly-standaside'), { recursive: true })
    writeFileSync(join(s.cache, 'nightly-standaside', `nightly-${day(now)}`), '')
    const r = s.run('nightly', now)
    expect(r.code, r.err).toBe(0)
    expect(s.dispatches()).toEqual([])
    expect(s.alerts()).toEqual([])
    expect(r.out).toContain('stood aside')
  })
})

describe('.github/workflows/ci-runner.yml run-name (R1-1)', () => {
  const yml = readFileSync(join(here, '..', '.github', 'workflows', 'ci-runner.yml'), 'utf8')
  const runName = yml.split('\n').find((l) => l.startsWith('run-name:')) ?? ''

  it('titles the two schedules and a dispatch with the input "CI runner nightly=<kind>", as the watchdog and nightly-check match', () => {
    expect(runName).toContain("format('CI runner nightly={0}'")
    expect(runName).toContain("github.event_name == 'schedule'")
    // the hostile cron is the same line the workflow's CI_HOSTILE and group use
    const hostileCron = /- cron: "(43 11 \* \* \*)"/.exec(yml)?.[1]
    expect(hostileCron).toBeDefined()
    expect(runName).toContain(`github.event.schedule == '${hostileCron}' && 'hostile' || 'nightly'`)
    expect(runName).toContain("inputs.nightly == 'nightly' || inputs.nightly == 'hostile'")
    expect(runName).toContain("format('CI runner nightly={0}', inputs.nightly)") // the choice input only, never free text
  })

  // the run-name expression, run as JavaScript (its operators mean the same here) over the contexts it reads
  const titleOf = (c: {
    event: string
    schedule?: string
    inputs?: Record<string, unknown>
    commit?: string
    pr?: string
  }) => {
    const expr = runName.replace(/^run-name:\s*\$\{\{/, '').replace(/\}\}\s*$/, '')
    const format = (f: string, ...a: unknown[]) => f.replace(/\{(\d)\}/g, (_m, i) => String(a[Number(i)]))
    const github = {
      event_name: c.event,
      event: {
        schedule: c.schedule,
        head_commit: { message: c.commit },
        pull_request: { title: c.pr },
      },
    }
    return new Function('github', 'inputs', 'format', `return (${expr})`)(github, c.inputs ?? {}, format)
  }

  it('the release dispatch (-f ref=<sha> -f run_anyway=true -f release=true) is titled "CI runner release"', () => {
    const inputs = { ref: 'a'.repeat(40), run_anyway: true, release: true, nightly: 'none', hostile: false }
    expect(titleOf({ event: 'workflow_dispatch', inputs })).toBe('CI runner release')
    // the nightly input still wins, and a dispatch without release keeps the workflow name
    expect(titleOf({ event: 'workflow_dispatch', inputs: { ...inputs, nightly: 'hostile' } })).toBe(
      'CI runner nightly=hostile',
    )
    expect(titleOf({ event: 'workflow_dispatch', inputs: { ...inputs, release: false } })).toBe('CI runner')
    // a push or a PR is never titled so by the workflow; only its own commit message or title could say it
    expect(titleOf({ event: 'push', commit: 'fix a thing' })).toBe('fix a thing')
    expect(titleOf({ event: 'pull_request', pr: 'a PR' })).toBe('a PR')
  })

  it('titles a dispatch with release=true "CI runner release", after the nightly titles, as ci-nightly.sh matches', () => {
    expect(runName).toContain("github.event_name == 'workflow_dispatch' && inputs.release && 'CI runner release'")
    expect(runName.indexOf("format('CI runner nightly={0}', inputs.nightly)")).toBeLessThan(
      runName.indexOf("'CI runner release'"),
    )
    expect(runName.indexOf("'CI runner release'")).toBeLessThan(runName.indexOf('github.event.head_commit.message'))
    expect(readFileSync(nightlyScript, 'utf8')).toContain('"CI runner release"')
  })

  it('keeps today’s title for everything else: a commit message, a PR title, else the workflow name', () => {
    expect(runName).toContain('github.event.head_commit.message || github.event.pull_request.title ||')
    expect(runName.trim().endsWith("'CI runner' }}")).toBe(true)
  })
})
