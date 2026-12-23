// A second Talos home on a Mac is not the app's: it runs Main as on Linux (tmux required, MainSupervisor for cli, no app pane signals).
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktopJsonPath } from '../../src/app-managed.ts'
import { superviseHost } from '../../src/supervisor/host-platform.ts'
import { macAppHome, readSupervisorConfig } from '../../src/supervisor/main-config.ts'

const dirs: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'second-home-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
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
})
