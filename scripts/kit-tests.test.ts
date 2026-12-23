// Runs every kit/scripts/test-*.sh, and kit/scripts/self-test.sh (required: see kitLaneScripts), the way a new owner's machine would: a short TMPDIR, an empty temp HOME, no XDG_* variables,
// no network opt-ins. Each script is its own test, so a failure names the script. A script that cannot run on this platform is
// listed in PLATFORM_ONLY and skipped by name with its reason printed; nothing is skipped without appearing in that list.
// Lines a script prints that start with "skip" (sub-checks it left out) are echoed too, so they are never silent: each one is
// matched against KNOWN_SKIPS in kit-run.ts and printed with its reason, or marked UNLISTED when nobody wrote a reason down.
// A script that hangs is killed together with everything it started (see kit-run.ts) and fails with the output it had printed.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { classifySkips, failureReport, kitLaneScripts, runScript } from './kit-run.ts'
import { ROOT } from './size-report.ts'

const KIT_SCRIPTS = join(ROOT, 'kit/scripts')
const TIMEOUT_MS = 300_000

/**
 * Script name -> its own time cap (scaled by the time factor below). test-update.sh (about 155 s with other suites running) and test-install.sh (about 103 s) each
 * hit the 290 s kill of the 300 s default in a loaded gate at factor 1 (a Mac with more than 4 cores), while the scripts were fine.
 * test-hub-fence.sh runs test-action-rules.sh and test-permission-relay.sh one after the other: about 117 s on a quiet Mac, mostly the
 * waits those two test, and 257 s on a busy one.
 */
const SLOW_MS: Record<string, number> = {
  'test-update.sh': 600_000,
  'test-install.sh': 600_000,
  'test-hub-fence.sh': 600_000,
}

/** Script name -> the platform it needs and why. Empty today: every kit test fakes `say`, `afplay` and `launchctl`, so all run anywhere. */
const PLATFORM_ONLY: Record<string, { platform: NodeJS.Platform; reason: string }> = {}

function scriptEnv(home: string, tmp: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith('XDG_') || k.startsWith('TALOS_TEST_') || k.startsWith('GIT_')) continue
    env[k] = v
  }
  // self-test.sh, run here and inside test-default-agent.sh, would run most of these scripts again. This file runs each one
  // already, so self-test.sh does only its own checks. The whole of it inside an agent folder, as an owner's upgrade runs it, is
  // root-install-v1-gate.test.ts, which runs whenever all the kit tests do.
  const suites = { TALOS_SELF_TEST_SUITES: 'skip' }
  // the machine's time factor is the one TALOS_TEST_ value the scripts read (a speed budget scales with it, as every test's does)
  const factor = process.env.TALOS_TEST_TIME_FACTOR
    ? { TALOS_TEST_TIME_FACTOR: process.env.TALOS_TEST_TIME_FACTOR }
    : {}
  return { ...env, ...suites, ...factor, HOME: home, TMPDIR: tmp, PYTHONDONTWRITEBYTECODE: '1' }
}

function skipReason(name: string, platform: NodeJS.Platform): string | undefined {
  const entry = PLATFORM_ONLY[name]
  return entry && entry.platform !== platform ? `${name} needs ${entry.platform}: ${entry.reason}` : undefined
}

// every test-*.sh, and self-test.sh (a required member, see LANE_REQUIRED_EXTRA in kit-run.ts)
// The update and hub-fence scripts each took over four minutes in the Linux baseline.
// Start both while the other scripts can use the remaining slots.
const longest = ['test-update.sh', 'test-hub-fence.sh']
const scripts = kitLaneScripts(KIT_SCRIPTS).sort((a, b) => Number(longest.includes(b)) - Number(longest.includes(a)))

describe('kit test scripts', () => {
  it("upgrade.sh's gate always runs self-test.sh with its suites, whatever the environment says", () => {
    const gate = readFileSync(join(KIT_SCRIPTS, 'upgrade.sh'), 'utf8')
      .split('\n')
      .filter((l) => l.includes('bash scripts/self-test.sh') && !/^\s*(red|echo|printf|#)/.test(l)) // runs, not advice text
    expect(gate.length).toBeGreaterThan(0)
    for (const l of gate) expect(l).toContain('TALOS_SELF_TEST_SUITES=run ')
  })

  // TALOS_KIT_ONLY (scripts/ci-local/jobs-check.sh, a release run and the nightly): only these scripts run
  const only = (process.env.TALOS_KIT_ONLY ?? '').split(',').filter(Boolean)
  for (const name of only.length ? only : scripts) {
    const reason = skipReason(name, process.platform)
    if (reason) {
      console.warn(`SKIPPED ${reason}`)
      it.skip(`${name} (${reason})`, () => {})
      continue
    }
    // x TALOS_TEST_TIME_FACTOR like every test budget: a flat cap killed test-hub-fence.sh (163 s alone) and test-update.sh at
    // 290 s in a loaded gate (factor 3), while the script itself was fine
    const timeoutMs = scaled(SLOW_MS[name] ?? TIMEOUT_MS)
    it.concurrent(name, { timeout: timeoutMs }, async () => {
      // Kill the script a little before the test timeout, so a hang reports as a failure with its output.
      const { code, out } = await runScript(join(KIT_SCRIPTS, name), {
        cwd: join(ROOT, 'kit'),
        timeoutMs: timeoutMs - 10_000,
        env: scriptEnv,
      })
      for (const { line, reason } of classifySkips(name, out))
        console.warn(`${name}: ${line} [${reason ?? 'UNLISTED skip: add it to KNOWN_SKIPS in kit-run.ts'}]`)
      expect(code, failureReport(out)).toBe(0)
    })
  }

  afterAll(() => {
    // The scripts must not leave files in kit/ (that would also break the tree check in kit-source.test.ts).
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
    const status = execFileSync('git', ['status', '--porcelain', '--', 'kit'], { cwd: ROOT, encoding: 'utf8', env })
    expect(status).toBe('')
  })
})
