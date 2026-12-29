// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { BUNDLED, install, KIT, macSandbox, type SB } from './root-install-sched-harness.ts'

it(
  'Chronos delivers from a quoted home and uninstall clears its notify command',
  () => {
    const mac = macSandbox()
    const home = join(mac.root, "o'brien home")
    mkdirSync(home)
    const sb: SB = { ...mac, home, agent: join(home, 'talos-agent') }
    const r = install(sb, ['--notify', 'macos', '--no-load'], { HOME: home })
    expect(r.code, r.out).toBe(0)
    const cfg = join(home, '.config', 'chronos', 'config.json')
    const script = join(home, '.config', 'talos', 'notify', 'macos.sh')
    // Chronos's own path to the command: bin/chronos-notify reads the config and runs it with the message
    const c = spawnSync('bash', [join(BUNDLED, 'bin', 'chronos-notify'), 'hello there'], {
      encoding: 'utf8',
      env: { PATH: sb.bin, HOME: home, CHRONOS_CONFIG: cfg },
    })
    expect(c.status, `${c.stdout}${c.stderr}`).toBe(0)
    expect(readFileSync(sb.log, 'utf8')).toMatch(/osascript.*hello there/) // macos.sh ran and called the (stubbed) osascript
    const u = spawnSync('bash', [join(KIT, 'uninstall.sh'), '--agent-dir', sb.agent, '--yes'], {
      encoding: 'utf8',
      env: { PATH: sb.bin, HOME: home, TALOS_INSTALL_OS: 'Darwin' },
    })
    expect(u.status, u.stderr).toBe(0)
    expect(JSON.parse(readFileSync(cfg, 'utf8')).notify).toBe('')
    expect(existsSync(script)).toBe(false)
  },
  scaled(300_000),
)
