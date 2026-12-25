// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh
// Chronos runs "notify" as a shell command, so the kit stores the path shell-quoted when it needs it (a home with a space or a quote
// in it) and leaves a plain path exactly as it was. Every reader of the value (uninstall.sh, the watcher) knows both forms.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { BUNDLED, installAside as install, KIT, macSandbox, type SB, snapshot } from './root-install-sched-harness.ts'

const notifyOf = (home: string) =>
  JSON.parse(readFileSync(join(home, '.config', 'chronos', 'config.json'), 'utf8')).notify as string

describe.concurrent('the notify command is stored so that Chronos can run it', () => {
  // (a plain path is stored as it is: root-install-flags.test.ts)
  it(
    'a home called "o\'brien home": Chronos\'s own notify call really runs the script, and uninstall.sh clears it, quoted or not',
    async () => {
      const mac = macSandbox()
      const home = join(mac.root, "o'brien home")
      mkdirSync(home)
      const sb: SB = { ...mac, home, agent: join(home, 'talos-agent') }
      const r = await install(sb, ['--notify', 'macos', '--no-load'], { HOME: home })
      expect(r.code, r.out).toBe(0)
      const cfg = join(home, '.config', 'chronos', 'config.json')
      const script = join(home, '.config', 'talos', 'notify', 'macos.sh')
      expect(notifyOf(home)).not.toBe(script) // it needed quoting
      // Chronos's own path to the command: bin/chronos-notify reads the config and runs it with the message
      const c = spawnSync('bash', [join(BUNDLED, 'bin', 'chronos-notify'), 'hello there'], {
        encoding: 'utf8',
        env: { PATH: sb.bin, HOME: home, CHRONOS_CONFIG: cfg },
      })
      expect(c.status, `${c.stdout}${c.stderr}`).toBe(0)
      expect(readFileSync(sb.log, 'utf8')).toMatch(/osascript.*hello there/) // macos.sh ran and called the (stubbed) osascript
      const uninstall = () => {
        const u = spawnSync('bash', [join(KIT, 'uninstall.sh'), '--agent-dir', sb.agent, '--yes'], {
          encoding: 'utf8',
          env: { PATH: sb.bin, HOME: home, TALOS_INSTALL_OS: 'Darwin' },
        })
        expect(u.stdout + u.stderr).toContain("cleared Chronos's notify")
        expect(notifyOf(home)).toBe('')
        expect(existsSync(script)).toBe(false)
      }
      uninstall()
      // as older kits stored it: the bare path
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, 'utf8')), notify: script }))
      mkdirSync(join(home, '.config', 'talos', 'notify'), { recursive: true })
      writeFileSync(script, '#!/bin/sh\n')
      uninstall()
    },
    scaled(300_000),
  )

  it(
    'a notify command someone else set is left as it is (and so is the file)',
    async () => {
      const sb = macSandbox()
      expect((await install(sb, ['--no-load'])).code).toBe(0)
      const cfg = join(sb.home, '.config', 'chronos', 'config.json')
      const j = JSON.parse(readFileSync(cfg, 'utf8'))
      j.notify = '/usr/local/bin/mine'
      writeFileSync(cfg, JSON.stringify(j))
      const before = snapshot(join(sb.home, '.config', 'chronos'))
      const r = await install(sb, ['--notify', 'macos', '--no-load'])
      expect(r.code, r.out).toBe(0)
      expect(notifyOf(sb.home)).toBe('/usr/local/bin/mine')
      expect(snapshot(join(sb.home, '.config', 'chronos'))).toEqual(before)
    },
    scaled(300_000),
  )
})
