// Chronos with every install, on Linux too (the roadmap item "the scheduler ships inside Talos"). The root ./install.sh installs the
// copy in this repository (apps/chronos) on Linux as it does on a Mac: no flag, nothing fetched, the Claude jobs off. A box with no
// user systemd still gets Chronos: the install finishes, and the output says what the background timer needs. --with-chronos does
// nothing now and says so in one line.
// gate-reads: install.sh kit/* apps/chronos/*
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { REPO, run, sandbox } from './root-install-harness.ts'

const BUNDLED = join(REPO, 'apps', 'chronos')
type Job = { id: string; enabled?: boolean }
const jobsOf = (home: string) =>
  JSON.parse(readFileSync(join(home, '.config', 'chronos', 'jobs.json'), 'utf8')) as Job[]

/** The sandbox is a Linux box: `uname -s` says Linux (the harness's default says Darwin), and there is no systemctl on its PATH. */
function linuxSandbox() {
  const sb = sandbox()
  rmSync(join(sb.bin, 'uname'), { force: true })
  writeFileSync(
    join(sb.bin, 'uname'),
    '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; *) echo Linux ;; esac\n',
  )
  chmodSync(join(sb.bin, 'uname'), 0o755)
  return sb
}
const linux = { TALOS_INSTALL_OS: 'Linux' }

describe('root install.sh on Linux: Chronos comes with Talos', () => {
  it(
    'a fresh Linux install with no user systemd sets Chronos up from this repo, jobs off, and says what the timer needs',
    () => {
      const sb = linuxSandbox()
      const r = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(r.code, r.out).toBe(0)
      expect(r.out).not.toMatch(/needs macOS|git clone|cloning/i)
      expect(r.out).not.toContain('github.com/treynortetik-creator/chronos')
      expect(readFileSync(join(sb.home, '.config', 'talos', 'chronos-dir'), 'utf8').trim()).toBe(BUNDLED)
      // the runtime is the copy in ~/.local/share/chronos, where the bridge looks; the units are written, nothing is started
      expect(existsSync(join(sb.home, '.local', 'share', 'chronos', 'bin', 'chronos'))).toBe(true)
      expect(existsSync(join(sb.home, '.config', 'systemd', 'user', 'chronos-tick.timer'))).toBe(true)
      expect(existsSync(join(sb.home, 'Library', 'LaunchAgents'))).toBe(false)
      // plain words for what it needs
      expect(r.out).toContain('no systemd user session here')
      expect(r.out).toContain('systemd=true')
      // jobs: only the two plain-command jobs run by themselves; every Claude job waits for the owner
      const jobs = jobsOf(sb.home).filter((j) => j.id.startsWith('talos-'))
      expect(jobs.length).toBeGreaterThan(0)
      expect(
        jobs
          .filter((j) => j.enabled)
          .map((j) => j.id)
          .sort(),
      ).toEqual(['talos-weekly-snapshot', 'talos-weekly-wiki-lint'])
      // the agent's session hook runs the copy that exists
      const settings = readFileSync(join(sb.agent, '.claude', 'settings.json'), 'utf8')
      expect(settings).toContain(join(sb.home, '.local', 'share', 'chronos', 'hooks'))
    },
    scaled(300_000),
  )

  it(
    "the distro's Setup, end to end in a temp home: the mark, the real install, then the real switch to Talos",
    () => {
      const sb = linuxSandbox()
      const setup = readFileSync(join(REPO, 'apps', 'windows', 'distro', 'setup-user.sh'), 'utf8')
      const fns = setup.slice(setup.indexOf('# >>> install_chronos'), setup.indexOf('# <<< install_chronos'))
      const step = (name: string) =>
        spawnSync('bash', ['-c', ['set -euo pipefail', 'DRY=0', fns, name].join('\n')], {
          encoding: 'utf8',
          env: { PATH: sb.bin, HOME: sb.home },
        })
      const before = step('chronos_before')
      expect(before.status, before.stderr).toBe(0)
      expect(existsSync(join(sb.home, '.config', 'chronos', '.talos-adopt'))).toBe(true)
      const r = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true }) // setup-user.sh's ./install.sh --yes --no-app
      expect(r.code, r.out).toBe(0)
      const after = step('chronos_after')
      expect(after.status, after.stderr).toBe(0)
      expect(after.stdout).toBe('Chronos: set up for Talos\n')
      const cfg = JSON.parse(readFileSync(join(sb.home, '.config', 'chronos', 'config.json'), 'utf8'))
      expect(cfg.session_runner).toBe('talos')
      expect(cfg.approval_required).toBe(true)
      expect(existsSync(join(sb.home, '.config', 'chronos', '.talos-adopt'))).toBe(false)
      // jobs are still off, bar the two plain commands
      expect(
        jobsOf(sb.home)
          .filter((j) => j.enabled)
          .map((j) => j.id)
          .sort(),
      ).toEqual(['talos-weekly-snapshot', 'talos-weekly-wiki-lint'])
    },
    scaled(300_000),
  )

  it(
    'a rerun turns the timer on once systemd answers: the files were written, nothing was enabled, now it is',
    () => {
      const sb = linuxSandbox()
      const first = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(first.code, first.out).toBe(0)
      // the words name commands that work
      expect(first.out).toContain(
        './install.sh in your Talos folder again, or: systemctl --user enable --now chronos-tick.timer',
      )
      // systemd now answers (a stand-in that remembers what it was asked and whether the timer is enabled)
      const state = join(sb.root, 'systemd-state')
      const calls = join(sb.root, 'systemctl.log')
      mkdirSync(state)
      writeFileSync(join(state, 'up'), '')
      writeFileSync(
        join(sb.bin, 'systemctl'),
        [
          '#!/bin/sh',
          `echo "systemctl $*" >> "${calls}"`,
          'case "$*" in',
          `  "--user show-environment"|"--user daemon-reload") [ -e "${state}/up" ] ;;`,
          `  "--user is-enabled chronos-tick.timer") [ -e "${state}/enabled" ] ;;`,
          `  "--user enable --now chronos-tick.timer") [ -e "${state}/up" ] && : > "${state}/enabled" ;;`,
          '  *) exit 1 ;;',
          'esac',
          '',
        ].join('\n'),
        { mode: 0o755 },
      )
      const second = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(second.code, second.out).toBe(0)
      expect(readFileSync(calls, 'utf8')).toContain('systemctl --user enable --now chronos-tick.timer')
      expect(existsSync(join(state, 'enabled'))).toBe(true)
      // and then it is a rerun that changes nothing
      const enables = () => readFileSync(calls, 'utf8').split('enable --now').length - 1
      const n = enables()
      const third = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(third.code, third.out).toBe(0)
      expect(third.out).toContain('Nothing to change')
      expect(enables()).toBe(n)
    },
    scaled(300_000),
  )

  /** systemd as a stand-in that remembers what it was asked. `masked`: it answers, and refuses to enable the timer. */
  function systemd(sb: ReturnType<typeof linuxSandbox>, opts: { masked?: boolean } = {}) {
    const state = join(sb.root, 'systemd-state')
    const calls = join(sb.root, 'systemctl.log')
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'up'), '')
    writeFileSync(
      join(sb.bin, 'systemctl'),
      [
        '#!/bin/sh',
        `echo "systemctl $*" >> "${calls}"`,
        'case "$*" in',
        `  "--user show-environment"|"--user daemon-reload") [ -e "${state}/up" ] ;;`,
        `  "--user is-enabled chronos-tick.timer") [ -e "${state}/enabled" ] ;;`,
        `  "--user enable --now chronos-tick.timer") ${opts.masked ? 'exit 1' : `[ -e "${state}/up" ] && : > "${state}/enabled"`} ;;`,
        '  *) exit 1 ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    const enables = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('enable --now').length - 1 : 0)
    return { state, enables }
  }
  const deferred = (sb: { home: string }) => join(sb.home, '.chronos', 'timer-deferred')

  it(
    'a timer the owner switched off is never turned back on by a rerun',
    () => {
      const sb = linuxSandbox()
      const sd = systemd(sb)
      const first = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(first.code, first.out).toBe(0)
      expect(existsSync(join(sd.state, 'enabled'))).toBe(true) // systemd was there: the timer is on
      expect(existsSync(deferred(sb))).toBe(false)
      rmSync(join(sd.state, 'enabled')) // the owner: systemctl --user disable --now chronos-tick.timer
      const n = sd.enables()
      const again = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(again.code, again.out).toBe(0)
      expect(sd.enables()).toBe(n)
      expect(existsSync(join(sd.state, 'enabled'))).toBe(false)
    },
    scaled(300_000),
  )

  it(
    'no systemd at install, then the owner turns the timer on by hand, a tick runs, he turns it off: a rerun leaves it off',
    () => {
      const sb = linuxSandbox()
      const first = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(first.code, first.out).toBe(0)
      expect(existsSync(deferred(sb))).toBe(true) // no systemd: the timer could not be turned on
      const sd = systemd(sb)
      writeFileSync(join(sd.state, 'enabled'), '') // the owner: systemctl --user enable --now chronos-tick.timer
      // the timer's first tick, started by systemd (INVOCATION_ID is what systemd sets for a unit); dry, so it starts nothing
      const tick = spawnSync('bash', [join(sb.home, '.local', 'share', 'chronos', 'bin', 'chronos-tick.sh')], {
        encoding: 'utf8',
        env: { PATH: sb.bin, HOME: sb.home, INVOCATION_ID: 'abc123', CHRONOS_DRYRUN: '1' },
      })
      expect(tick.status, tick.stderr).toBe(0)
      expect(existsSync(deferred(sb))).toBe(false)
      rmSync(join(sd.state, 'enabled')) // the owner switches it off
      const n = sd.enables()
      const again = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(again.code, again.out).toBe(0)
      expect(sd.enables()).toBe(n)
      expect(existsSync(join(sd.state, 'enabled'))).toBe(false)
    },
    scaled(300_000),
  )

  it(
    'a rerun that finds the timer already on drops the deferred marker, so a later switch-off is never undone',
    () => {
      const sb = linuxSandbox()
      expect(run(sb, ['--no-app', '--yes'], linux, { keepChronos: true }).code).toBe(0)
      expect(existsSync(deferred(sb))).toBe(true)
      const sd = systemd(sb)
      writeFileSync(join(sd.state, 'enabled'), '') // turned on by hand, no tick yet
      expect(run(sb, ['--no-app', '--yes'], linux, { keepChronos: true }).code).toBe(0)
      expect(existsSync(deferred(sb))).toBe(false)
      rmSync(join(sd.state, 'enabled'))
      const n = sd.enables()
      expect(run(sb, ['--no-app', '--yes'], linux, { keepChronos: true }).code).toBe(0)
      expect(sd.enables()).toBe(n)
    },
    scaled(300_000),
  )

  it(
    'a masked timer stays masked: said in the right words, no marker, and a rerun never tries again',
    () => {
      const sb = linuxSandbox()
      const sd = systemd(sb, { masked: true })
      const first = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(first.code, first.out).toBe(0)
      expect(first.out).toContain('would not turn it on')
      expect(first.out).toContain('masked')
      expect(first.out).not.toContain('no systemd user session')
      expect(existsSync(deferred(sb))).toBe(false)
      const n = sd.enables()
      expect(run(sb, ['--no-app', '--yes'], linux, { keepChronos: true }).code).toBe(0)
      expect(sd.enables()).toBe(n)
    },
    scaled(300_000),
  )

  it(
    'a rerun with --no-load leaves the timer off, as asked',
    () => {
      const sb = linuxSandbox()
      expect(run(sb, ['--no-app', '--yes'], linux, { keepChronos: true }).code).toBe(0)
      const state = join(sb.root, 'systemd-state')
      mkdirSync(state)
      writeFileSync(join(state, 'up'), '')
      writeFileSync(
        join(sb.bin, 'systemctl'),
        `#!/bin/sh\ncase "$*" in "--user show-environment") exit 0 ;; *) exit 1 ;; esac\n`,
        { mode: 0o755 },
      )
      const r = run(sb, ['--no-app', '--yes', '--no-load'], linux, { keepChronos: true })
      expect(r.code, r.out).toBe(0)
      expect(existsSync(join(state, 'enabled'))).toBe(false)
    },
    scaled(300_000),
  )

  it(
    'a second Linux run changes nothing and says so',
    () => {
      const sb = linuxSandbox()
      expect(run(sb, ['--no-app', '--yes'], linux, { keepChronos: true }).code).toBe(0)
      const r = run(sb, ['--no-app', '--yes'], linux, { keepChronos: true })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('Nothing to change')
    },
    scaled(300_000),
  )

  it('the help says Chronos always installs and marks --no-chronos as for the tests', () => {
    const sb = linuxSandbox()
    const r = run(sb, ['--help'], linux, { keepChronos: true })
    expect(r.code).toBe(0)
    expect(r.out).toContain('--no-chronos      for the tests only')
    expect(r.out).toContain('does nothing now (Chronos always installs)')
  })
})
