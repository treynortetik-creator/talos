// A second Talos home on a Mac is not the app's: it runs Main as on Linux (tmux required, MainSupervisor for cli, no app pane signals).
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { cmdSupervise, SUPERVISOR_FILES } from '../../src/supervisor/cli.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { isMacAppHome, macAppHome, readSupervisorConfig } from '../../src/supervisor/main-config.ts'

const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'second-home-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('which home takes the Mac behaviour', () => {
  it('only a darwin supervisor on the app home does', () => {
    const user = tmp()
    const app = macAppHome(user)
    expect(isMacAppHome(app, user, 'darwin')).toBe(true)
    expect(isMacAppHome(join(user, 'fleet-home'), user, 'darwin')).toBe(false)
    expect(isMacAppHome(app, user, 'linux')).toBe(false)
  })
  it('follows desktop.json, so a home it names is the app’s and the default is not', () => {
    const user = tmp()
    const named = join(user, 'named-home')
    mkdirSync(join(user, 'Library', 'Application Support', 'Talos'), { recursive: true })
    mkdirSync(join(user, '.config', 'talos'), { recursive: true })
    for (const f of [
      join(user, 'Library', 'Application Support', 'Talos', 'desktop.json'),
      join(user, '.config', 'talos', 'desktop.json'),
    ])
      writeFileSync(f, JSON.stringify({ env: { TALOS_APP_HOME: named } }))
    expect(isMacAppHome(named, user, 'darwin')).toBe(macAppHome(user) === named)
  })
})

describe('supervise on a Mac, in a home that is not the app’s', () => {
  it('needs tmux as on Linux: no tmux is an exit 1 naming tmux, never a supervisor with no pane host', async () => {
    const home = tmp()
    const userHome = tmp()
    const agent = join(home, 'agent')
    mkdirSync(agent)
    writeFileSync(join(home, SUPERVISOR_FILES.config), JSON.stringify({ agent_dir: agent }))
    const env = { PATH: process.env.PATH, SHELL: process.env.SHELL }
    const was = superviseHost.platform
    superviseHost.platform = 'darwin'
    const bin = join(home, 'bin') // ps only (the lock reads its own start time with it), no tmux
    mkdirSync(bin)
    symlinkSync('/bin/ps', join(bin, 'ps'))
    process.env.PATH = bin
    process.env.SHELL = '/usr/bin/false' // a login shell that fails: the supervisor's own PATH is all it has
    const err: string[] = []
    try {
      const code = await cmdSupervise({ home, userHome } as never, [], {
        out: () => {},
        err: (l: string) => err.push(l),
      } as never)
      expect(err.join('\n')).toContain('tmux 3.2 or newer is needed')
      expect(code).toBe(1)
    } finally {
      superviseHost.platform = was
      if (env.PATH === undefined) delete process.env.PATH
      else process.env.PATH = env.PATH
      if (env.SHELL === undefined) delete process.env.SHELL
      else process.env.SHELL = env.SHELL
    }
  })
})

describe('desktop.json speaks for the app’s own home only (sdk_default and the permission-mode carry-over)', () => {
  const MODE = ['--permission-mode=plan', '--dangerously-load-development-channels', 'server:talos-app']
  function world(home: (user: string) => string) {
    const user = tmp()
    const h = home(user)
    const agent = join(user, 'agent')
    mkdirSync(agent, { recursive: true })
    mkdirSync(h, { recursive: true })
    mkdirSync(join(user, 'Library', 'Application Support', 'Talos'), { recursive: true })
    writeFileSync(
      desktopJsonPath(user),
      JSON.stringify({ sdk_default: true, agent_dir: agent, args: ['--permission-mode', 'plan'] }),
    )
    writeFileSync(join(h, 'supervisor.json'), JSON.stringify({ agent_dir: agent }))
    return { user, h }
  }
  const was = superviseHost.platform
  afterEach(() => {
    superviseHost.platform = was
  })

  it('the app’s home on a Mac takes both', () => {
    superviseHost.platform = 'darwin'
    const w = world(macAppHome)
    const cfg = readSupervisorConfig(w.h, w.user, undefined, () => {})
    expect(cfg).toMatchObject({ runtime: 'sdk', args: MODE })
  })
  it('a second home on a Mac gets neither: cli, and no carried mode', () => {
    superviseHost.platform = 'darwin'
    const w = world((u) => join(u, 'fleet-home'))
    const cfg = readSupervisorConfig(w.h, w.user, undefined, () => {})
    expect(cfg).toMatchObject({ runtime: 'cli' })
    expect((cfg as { args: string[] }).args).not.toContain('--permission-mode=plan')
  })
  it('Linux gets neither', () => {
    superviseHost.platform = 'linux'
    const w = world(macAppHome)
    const cfg = readSupervisorConfig(w.h, w.user, undefined, () => {})
    expect(cfg).toMatchObject({ runtime: 'cli' })
    expect((cfg as { args: string[] }).args).not.toContain('--permission-mode=plan')
  })
  it('a desktop path a caller passes is believed over the home test (the seam), even for a second home', () => {
    superviseHost.platform = 'darwin'
    const w = world((u) => join(u, 'fleet-home'))
    writeFileSync(
      join(w.h, 'supervisor.json'),
      JSON.stringify({ agent_dir: join(w.user, 'agent'), main: { runtime: 'sdk' } }),
    )
    const cfg = readSupervisorConfig(w.h, w.user, desktopJsonPath(w.user), () => {})
    expect((cfg as { args: string[] }).args).toContain('--permission-mode=plan')
  })
})
