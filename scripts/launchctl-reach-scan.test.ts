// gate-reads: kit/scripts/launchd-guard.sh kit/uninstall.sh
// Agents carry their own guard and may run without a Chronos checkout.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

it('the shipped kit blocks the system launchctl from a different home', () => {
  const root = mkdtempSync(join(tmpdir(), 'talos-launchd-guard-'))
  try {
    const home = join(root, 'home')
    mkdirSync(home)
    const ctl = join(root, 'launchctl')
    writeFileSync(ctl, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const guard = resolve(__dirname, '../kit/scripts/launchd-guard.sh')
    const refused = (homeDir: string) =>
      spawnSync('/bin/bash', ['-c', '. "$1" && chronos_launchd_refused', 'guard', guard], {
        env: {
          PATH: root,
          HOME: homeDir,
          CHRONOS_TEST_MODE: '1',
          CHRONOS_SYSTEM_LAUNCHCTL: ctl,
          CHRONOS_REAL_HOME: home,
        },
      }).status
    expect(refused(root)).toBe(0)
    expect(refused(home)).toBe(1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
