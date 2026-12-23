// gate-reads: kit/* scripts/install-*.sh
// kit/install.sh says the Chronos clone an older install made (~/.local/share/talos/chronos) "is no longer used". A kit with no
// apps/chronos beside it (inside an agent folder, or a plugin release) can be using exactly that clone, recorded in
// ~/.config/talos/chronos-dir: then it must not say so.
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { refusingPath } from './root-install-harness.ts'
import { BUNDLED, cfgPath, kitRun, macSandbox, recordPath } from './root-install-sched-harness.ts'

function withOldClone() {
  const sb = macSandbox()
  const vendor = join(sb.home, '.local', 'share', 'talos', 'chronos')
  mkdirSync(join(sb.home, '.local', 'share', 'talos'), { recursive: true })
  cpSync(BUNDLED, vendor, { recursive: true, filter: (p) => !p.includes('/tests') })
  mkdirSync(join(sb.home, '.config', 'talos'), { recursive: true })
  writeFileSync(recordPath(sb), `${vendor}\n`)
  mkdirSync(join(sb.home, '.config', 'chronos'), { recursive: true })
  writeFileSync(cfgPath(sb), `{"workspace": "${sb.agent}", "notify": ""}\n`)
  return { sb, vendor }
}
const NO_BUNDLED = { TALOS_CHRONOS_BUNDLED: '/nonexistent/clone/apps/chronos' }

describe('the older Chronos clone', () => {
  it(
    'is not called unused when it is the Chronos in use (a kit with no apps/chronos beside it, the record names the clone)',
    () => {
      const { sb, vendor } = withOldClone()
      expect(kitRun(sb, ['--agent-dir', sb.agent, '--no-chronos']).code).toBe(0)
      const r = kitRun(sb, ['--agent-dir', sb.agent, '--add-to-existing', '--no-load'], NO_BUNDLED)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`Chronos from this clone: ${vendor}`)
      expect(r.out).not.toContain('is no longer used')
    },
    scaled(300_000),
  )

  it(
    'is still called unused when the bundled Chronos is the one in use',
    () => {
      const { sb, vendor } = withOldClone()
      writeFileSync(recordPath(sb), `${BUNDLED}\n`)
      expect(kitRun(sb, ['--agent-dir', sb.agent, '--no-chronos']).code).toBe(0)
      const r = kitRun(sb, ['--agent-dir', sb.agent, '--add-to-existing', '--no-load'])
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`${vendor}, is no longer used`)
    },
    scaled(300_000),
  )

  it(
    'is kept even when nobody changed it, by a kit with no apps/chronos beside it: that kit has no Chronos of its own to move to',
    () => {
      const { sb, vendor } = withOldClone()
      const g = (...a: string[]) =>
        spawnSync(
          'git',
          ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...a],
          {
            cwd: vendor,
            encoding: 'utf8',
            env: { PATH: refusingPath(), GIT_CONFIG_GLOBAL: '/dev/null' },
          },
        ).stdout.trim()
      g('init', '-q', '-b', 'main')
      g('add', '-A')
      g('commit', '-q', '-m', 'pinned')
      g('remote', 'add', 'origin', 'https://github.com/treynortetik-creator/chronos')
      expect(kitRun(sb, ['--agent-dir', sb.agent, '--no-chronos']).code).toBe(0)
      const r = kitRun(sb, ['--agent-dir', sb.agent, '--add-to-existing', '--no-load'], {
        ...NO_BUNDLED,
        TALOS_OLD_CLONE_PINS: g('rev-parse', 'HEAD'),
      })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(`Chronos from this clone: ${vendor}`)
      expect(r.out).not.toContain('The old copy is no longer used')
      expect(readFileSync(recordPath(sb), 'utf8').trim()).toBe(vendor)
    },
    scaled(300_000),
  )
})
