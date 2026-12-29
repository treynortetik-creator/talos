// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { BUNDLED, kitRun, macSandbox, markerThere, recordPath } from './root-install-sched-harness.ts'

it(
  "--chronos-path DIR with Chronos's python missing: exit 10, and the record that was there is restored",
  () => {
    const sb = macSandbox()
    mkdirSync(join(sb.home, '.config', 'talos'), { recursive: true })
    writeFileSync(recordPath(sb), '/elsewhere/chronos\n')
    const r = kitRun(sb, ['--agent-dir', sb.agent, '--chronos-path', BUNDLED], {
      CHRONOS_PYTHON: '/nonexistent/python3',
    })
    expect(r.code, r.out).toBe(10)
    expect(readFileSync(recordPath(sb), 'utf8')).toBe('/elsewhere/chronos\n')
    expect(markerThere(sb)).toBe(false)
  },
  scaled(300_000),
)
