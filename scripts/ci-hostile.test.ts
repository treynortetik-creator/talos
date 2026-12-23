// gate-reads: .github/workflows/ci-runner.yml
// The hostile nightly (docs/CI-MACHINES.md, "The hostile nightly"): main's tests under conditions the other runs never see. Its
// clock shift (scripts/ci-local/hostile-clock.cjs), its conditions and load (scripts/ci-local/hostile.sh), its own contexts
// (hostile-ci/*, never main's verdict) and how the workflow names it. The alert and report are in ci-alert.test.ts. Fakes only:
// a local "origin", a fake gh, sleeping burners (CPU_BURN_IDLE=1).
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'
import { fakeTool } from './fake-tool'
import { spaceFreeTmp } from './space-free-tmp.ts'

const here = dirname(fileURLToPath(import.meta.url))
const DAY = 86_400_000
const SHIFT = 30 * DAY
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })

const dirs: string[] = []
const live: ChildProcess[] = []
afterEach(() => {
  for (const c of live.splice(0)) c.kill('SIGKILL')
})
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const scratch = () => {
  const d = mkdtempSync(join(spaceFreeTmp(), 'cih-')) // hostile.sh leaves its clock shift out when the clone's path has a space, by design
  dirs.push(d)
  return d
}

const hasBun = spawnSync('bun', ['--version']).status === 0

// ci-local.sh itself, CI_HOSTILE=1: a fake job reports what it sees. The same harness as ci-local-runner-status.test.ts.
function ciLocal(job: string, hostile = '1') {
  const T = scratch()
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim()
  const src = join(T, 'src')
  mkdirSync(src)
  git(src, 'init', '-q', '-b', 'main')
  writeFileSync(join(src, 'a.txt'), 'a\n')
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', 'a')
  const origin = join(T, 'origin.git')
  git(T, 'clone', '-q', '--bare', src, origin)
  const clone = join(T, 'clone')
  git(T, 'clone', '-q', origin, clone)
  const scripts = join(clone, 'scripts')
  mkdirSync(scripts)
  writeFileSync(
    join(scripts, 'ci-local.sh'),
    readFileSync(join(here, 'ci-local.sh'), 'utf8').replace('\ncd "$WT"\n', `\n${job}\ncd "$WT"\n`),
  )
  copyCiLocalParts(scripts)
  for (const h of ['ci-swift-retry.sh', 'ci-flake-vitest.ts', 'cpu-burn.sh', 'heavy-lock.sh'])
    cpSync(join(here, h), join(scripts, h))
  const bin = join(T, 'bin')
  mkdirSync(bin)
  const home = join(T, 'home')
  mkdirSync(home)
  fakeTool(bin, 'gh', '#!/bin/bash\ncase "$1" in repo) exit 1 ;; api) echo "$*" >> "$GH_LOG" ;; esac\n')
  fakeTool(bin, 'pnpm', '#!/bin/bash\nexit 0\n')
  fakeTool(bin, 'bun', '#!/bin/bash\nexit 0\n')
  const env = {
    ...cleanEnv(),
    CI_MAX_LOAD: '0',
    CI_POLL: '0.05',
    CI_LOCK_TIMEOUT: '30',
    TALOS_CI_NESTED: '0',
    CI_SLOTS: '1',
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    GH_LOG: join(T, 'gh.log'),
    TMPDIR: T,
    CI_REPO: 'owner/repo',
    CI_HOSTILE: hostile,
    CPU_BURN_IDLE: '1',
    TALOS_HEAVY_GUARD: '/nonexistent',
  }
  const child = spawn('bash', [join(scripts, 'ci-local.sh'), '--ref', 'HEAD', '--jobs', 'long'], { cwd: clone, env })
  live.push(child)
  let out = ''
  child.stdout?.on('data', (d) => {
    out += d
  })
  child.stderr?.on('data', (d) => {
    out += d
  })
  const done = new Promise<number>((r) => child.on('exit', (c, s) => r(c ?? (s ? 128 : -1))))
  const cache = join(home, '.cache/talos-ci')
  return {
    done,
    out: () => out,
    home,
    cache,
    posted: () => (existsSync(env.GH_LOG) ? readFileSync(env.GH_LOG, 'utf8') : ''),
    short: git(clone, 'rev-parse', '--short=7', 'HEAD'),
  }
}

describe('ci-local.sh with CI_HOSTILE=1: hostile-ci/* only, and every job runs under the conditions', () => {
  it('the job sees the time zone, the temp folder with a space, the clock shift; it posts hostile-ci/long, never local-ci/*', async () => {
    const r = ciLocal(
      `job_long() { { echo "TZ=$TZ"; echo "TMPDIR=$TMPDIR"; echo "REAL=$(cd "$TMPDIR" && pwd -P)"; echo "MS=$TALOS_HOSTILE_CLOCK_MS"; echo "NO=$NODE_OPTIONS"; echo "child=$(bash -c 'echo "\${CI_HOSTILE:-unset}"')"
  node -e 'console.log("days=" + Math.round((Date.now() - performance.timeOrigin - performance.now()) / 864e5))'; } > "$HOME/seen"; ci_mutex "$LOCKS" suites true; }`,
    )
    expect(await r.done, r.out()).toBe(0)
    const seen = readFileSync(join(r.home, 'seen'), 'utf8')
    expect(seen).toMatch(/^TZ=Pacific\/(Kiritimati|Pago_Pago)$/m)
    expect(seen).toMatch(new RegExp(`^TMPDIR=${r.cache}/hostile tmp/talos-ci-s1$`, 'm'))
    // the job's TMPDIR resolves into the real folder behind the link. Compared with that folder, not with "differs from
    // TMPDIR": on a Mac the scratch cache already sits under /var/folders (a link), so "differs" holds without our link
    const asWritten = /^TMPDIR=(.*)$/m.exec(seen)?.[1]
    expect(/^REAL=(.*)$/m.exec(seen)?.[1]).toBe(join(realpathSync(r.cache), 'hostile tmp real', 'talos-ci-s1'))
    expect(asWritten).not.toContain('hostile tmp real')
    expect(seen).toContain(`MS=${SHIFT}\n`)
    expect(seen).toMatch(/^NO=.*--require=\S+\/scripts\/ci-local\/hostile-clock\.cjs$/m)
    expect(seen).toContain('days=30\n')
    expect(seen).toContain('child=unset\n') // a test's own ci-local copy never inherits it (export -n)
    const p = r.posted()
    expect(p).toMatch(/state=pending .*context=hostile-ci\/long /)
    expect(p).toMatch(/state=success .*context=hostile-ci\/long /)
    expect(p).not.toMatch(/context=(local-ci|report-ci|ci-part|nightly-ci)\//)
    // the conditions in the run's log and kept for the report; the job's one hold of the heavy lock had its burner
    expect(r.out()).toMatch(/ci-local: hostile: clock: \+30 days/)
    expect(r.out()).toMatch(/ci-local: hostile: temp folder: /)
    expect(readFileSync(join(r.cache, 'hostile', `${r.short}.conditions`), 'utf8')).toMatch(/^time zone: /m)
    // and a copy beside the job logs, which the report falls back on
    expect(readFileSync(join(r.cache, 'logs', 'hostile', `${r.short}-hostile.conditions`), 'utf8')).toMatch(
      /^time zone: /m,
    )
    expect(readFileSync(join(r.cache, 'hostile', `${r.short}.load`), 'utf8')).toMatch(
      /^load: burner stopped, none left \(group \d+\)$/m,
    )
  })
})
