// scripts/red-triage.ts: when a local-ci job goes red, read its log, rerun the failing test files alone and under load in a throwaway
// checkout, label each failure TEST / RUNNER / APP-likely and say so. Fake logs and a fake rerun command: nothing real is rerun, no
// lock is taken, nothing is posted. The report is read-only: the one file it may write is a message in alerts/.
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
import { afterAll, describe, expect, it, vi } from 'vitest'
import { killPid } from '../packages/testkit/src/pid-guard.ts'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'

const here = dirname(fileURLToPath(import.meta.url))
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) {
    try {
      for (const p of readFileSync(join(d, 'burn.pids'), 'utf8').split('\n').filter(Boolean))
        killPid(Number(p), 'SIGKILL')
    } catch {
      // none left
    }
    rmSync(d, { recursive: true, force: true })
  }
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}

const WT = '/cache/wt/talos-ci-d0e8b32.A74k'

const BUN = `
test/schedules/tools.test.ts: exit 1
bun test v1.3.11 (af24e281)

::group::test/schedules/tools.test.ts:
65 |       ...CONFIG_BRIDGE_TOOLS,
70 |     expect(names.length).toBe(
                              ^
error: expect(received).toBe(expected)

Expected: 21
Received: 22

      at <anonymous> (${WT}/apps/bridge/test/schedules/tools.test.ts:70:26)

::error file=../../x/tools.test.ts,line=70,col=26,title=error: expect(received).toBe(expected)::Expected: 21%0AReceived: 22
(fail) registration > the four schedule tools are registered [1399.30ms]
(pass) registration > the instructions carry the Schedules paragraph (S6.2)

::endgroup::
test/schedules/tools.test.ts: failed again on retry: exit 1
::group::test/schedules/tools.test.ts:
error: expect(received).toBe(expected)
      at <anonymous> (${WT}/apps/bridge/test/schedules/tools.test.ts:70:26)
(fail) registration > the four schedule tools are registered [952.85ms]
::endgroup::
`

// ---- the command, end to end, with a fake cache, a fake lock, a fake burn and a fake rerun command ----
const TRIAGE_SCRIPT = join(here, 'red-triage.ts')
function box(logs: Record<string, string>) {
  const d = tmp('rt-cli-')
  const cache = join(d, 'cache')
  mkdirSync(join(cache, 'logs'), { recursive: true })
  for (const [n, t] of Object.entries(logs)) writeFileSync(join(cache, 'logs', n), t)
  // a repo that knows the sha, so `git rev-parse` can resolve it
  const repo = join(d, 'repo')
  mkdirSync(repo)
  const g = (...a: string[]) =>
    spawnSync('git', a, {
      cwd: repo,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_AUTHOR_NAME: 'A',
        GIT_AUTHOR_EMAIL: 'a@example.com',
        GIT_COMMITTER_NAME: 'A',
        GIT_COMMITTER_EMAIL: 'a@example.com',
      },
    })
  g('init', '-q')
  writeFileSync(join(repo, 'f'), 'x')
  g('add', '-A')
  g('commit', '-qm', 'one')
  const sha = g('rev-parse', 'HEAD').stdout.trim()
  const lockLog = join(d, 'lock.log')
  const lock = join(d, 'lock.sh')
  writeFileSync(
    lock,
    `#!/usr/bin/env bash
case "$1" in
  held) [ "\${FAKE_HELD:-}" = 1 ] ;;
  run) shift; printf '%s\\n' "$*" >> "${lockLog}"; [ -z "\${FAKE_REFUSE:-}" ] || exit 75
    shift; [ "$1" = -- ] && shift; FAKE_HELD=1 exec "$@" ;;
  *) exit 64 ;;
esac
`,
  )
  const burn = join(d, 'burn.sh')
  writeFileSync(
    burn,
    '#!/usr/bin/env bash\nprintf "burn %s\\n" "$*" >> "$FAKE_BURN_LOG"\necho $$ >> "$FAKE_BURN_PIDS"\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n',
  )
  const plan = join(d, 'plan')
  mkdirSync(plan)
  const runner = join(d, 'runner.sh')
  // <phase>.<n>.out and .rc: the n-th run of that phase; a phase with no more files passes
  writeFileSync(
    runner,
    `#!/usr/bin/env bash
[ "\${FAKE_HELD:-}" = 1 ] || { echo "the rerun ran outside the heavy lock"; exit 99; }
phase="$1"; c="${plan}/$phase.count"; n=$(( $(cat "$c" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$c"
printf '%s\\n' "$*" >> "${plan}/calls"
printf '%s\\n' "\${GATE_STOP_WAIT:-default}" >> "${plan}/stopwait"
[ -f "${plan}/$phase.$n.sleep" ] && sleep "$(cat "${plan}/$phase.$n.sleep")"
[ -f "${plan}/$phase.$n.out" ] && cat "${plan}/$phase.$n.out" || echo "  1 passed (1s)"
[ -f "${plan}/$phase.$n.rc" ] && exit "$(cat "${plan}/$phase.$n.rc")"; exit 0
`,
  )
  for (const f of [lock, burn, runner]) chmodSync(f, 0o755)
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: d,
    TALOS_CI_CACHE: cache,
    RED_TRIAGE_REPO: repo,
    RED_TRIAGE_LOCK: lock,
    RED_TRIAGE_BURN: burn,
    RED_TRIAGE_RUNNER: runner,
    FAKE_BURN_LOG: join(d, 'burn.log'),
    FAKE_BURN_PIDS: join(d, 'burn.pids'),
  }
  const run = (args: string[], extra: Record<string, string> = {}, ms = scaled(50_000)) =>
    spawnSync('node', [TRIAGE_SCRIPT, ...args], { cwd: d, env: { ...env, ...extra }, encoding: 'utf8', timeout: ms })
  const alerts = () =>
    existsSync(join(cache, 'alerts')) ? readdirSync(join(cache, 'alerts')).filter((n) => n.endsWith('.txt')) : []
  const read = (n: string) => readFileSync(join(d, n), 'utf8')
  return { d, cache, sha, plan, lockLog, run, alerts, env, read }
}

describe('the command', () => {
  it('reruns each failing file alone and under load, inside the heavy lock, and labels from the counts', () => {
    const b = box({})
    const sha7 = b.sha.slice(0, 7)
    writeFileSync(join(b.cache, 'logs', `${sha7}-check.log`), BUN)
    // alone: pass x2; under load: the test fails the first run, passes the second
    writeFileSync(join(b.plan, 'loaded.1.out'), BUN)
    writeFileSync(join(b.plan, 'loaded.1.rc'), '1')
    const r = b.run([sha7, 'check', '--runs', '2', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/TEST/)
    expect(r.stdout).toMatch(/alone 2 of 2 passed/)
    expect(r.stdout).toMatch(/under load 1 of 2 passed/)
    const lock = readFileSync(b.lockLog, 'utf8')
    expect(lock).toContain('red-triage')
    const calls = readFileSync(join(b.plan, 'calls'), 'utf8').trim().split('\n')
    expect(calls).toHaveLength(4)
    expect(calls.slice(0, 2).every((c) => c.startsWith('alone bun'))).toBe(true)
    expect(calls.slice(2).every((c) => c.startsWith('loaded bun'))).toBe(true)
    expect(readFileSync(b.env.FAKE_BURN_LOG, 'utf8').trim().split('\n')).toHaveLength(2) // one burner a loaded rerun, none for the alone ones
    expect(b.alerts()).toEqual([]) // --dry-run posts nothing
  })
})
