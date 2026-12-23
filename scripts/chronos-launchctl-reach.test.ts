// CI's Macs run these installer tests on a real login session (scripts/ci-local/macos-only.sh), so no test may ever load into it, or
// remove from it. The proof is in the product, not in each test's stubs: the scripts that bootstrap or bootout Chronos ask
// launchd-guard.sh first, and it refuses the system launchctl for any HOME that is not the user's own. Here the launchctl stub stands
// as the system one (CHRONOS_SYSTEM_LAUNCHCTL) and HOME is a sandbox, as in every listed test; nothing is ever loaded or unloaded.
// Which shipped files change launchd at all, and that each asks its guard first, is scripts/launchctl-reach-scan.test.ts (a read-only
// scan, gated on every file it reads; this file's installer runs are slow).
// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { REPO } from './root-install-harness.ts'
import { install, kitRun, lcCalls, macSandbox, markerPath, type SB } from './root-install-sched-harness.ts'

/** The system launchctl: the sandbox's own stub, so a call that got past the guard is recorded, never made. */
const asSystem = (sb: SB) => ({
  CHRONOS_SYSTEM_LAUNCHCTL: join(sb.bin, 'launchctl'),
})
const changed = (sb: SB) =>
  lcCalls(sb)
    .split('\n')
    .filter((l) => l !== '' && !/^(print|list)\b/.test(l))

describe("no test reaches a real login session's launchd", () => {
  it(
    'a fresh install (jobs and session hook too) loads nothing, is not failed by it, and says the scheduler was not added',
    () => {
      const sb = macSandbox()
      const r = install(sb, [], asSystem(sb))
      expect(r.code, r.out).toBe(0)
      expect(changed(sb)).toEqual([])
      expect(JSON.parse(readFileSync(markerPath(sb), 'utf8')).reason).toBe('launchctl')
      // asked for on purpose: loud, and still nothing
      const again = kitRun(sb, ['--agent-dir', sb.agent, '--add-to-existing', '--reinstall-chronos'], asSystem(sb))
      expect(again.code, again.out).toBe(13)
      expect(changed(sb)).toEqual([])
    },
    scaled(300_000),
  )

  it(
    'the uninstaller unloads nothing, and the control: a launchctl that is not the system one is asked',
    () => {
      const sb = macSandbox()
      expect(install(sb).code).toBe(0)
      expect(changed(sb).some((l) => l.startsWith('bootstrap'))).toBe(true) // the recorder records
      const before = changed(sb).length
      const un = (env: Record<string, string>) =>
        execFileSync('bash', [join(REPO, 'apps', 'chronos', 'uninstall.sh')], {
          encoding: 'utf8',
          cwd: sb.home,
          env: { PATH: sb.bin, HOME: sb.home, CHRONOS_TEST_MODE: '1', ...env },
        })
      expect(un(asSystem(sb))).toContain('not unloaded')
      expect(changed(sb).length).toBe(before)
      un({})
      expect(
        changed(sb)
          .slice(before)
          .every((l) => l.startsWith('bootout')),
      ).toBe(true)
      expect(changed(sb).length).toBeGreaterThan(before)
    },
    scaled(300_000),
  )

  it('chronos_runlog’s probe asks before it submits', () => {
    const text = readFileSync(join(REPO, 'apps/chronos/lib/chronos_runlog.py'), 'utf8')
    expect(text.indexOf('C.pretend_home()')).toBeGreaterThan(0)
    expect(text.indexOf('[launchctl, "submit"')).toBeGreaterThan(text.indexOf('C.pretend_home()'))
  })
})
