// The opt-in OS sandbox (guards/os-sandbox.ts): the settings it builds, the hard-link preflight, Main's launch with the switch on and
// off, a worker's spec, and the `talos-app sandbox` command. Temp folders only; Claude Code is never run here (the real run is the
// verify step in the change's report). Paths are real paths: a temp folder may sit behind a link (a Mac's /tmp).

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadExampleConfig } from '@talos-app/testkit'
import { agentCliRefusal } from '../src/agent-cli.ts'
import { loadEnv } from '../src/config.ts'
import { withGuardsSettings } from '../src/guards/install.ts'
import { launchDefaults, mainLaunchArgs, mainLaunchPath } from '../src/guards/main-launch.ts'
import { osSandboxPreflight, osSandboxSettings, prepareOsSandbox } from '../src/guards/os-sandbox.ts'
import { SETTINGS_LOCKED } from '../src/trust.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (prefix = 'tsbx-') => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)))
  dirs.push(d)
  return d
}
/** A Talos home with every protected file in place, link count 1. */
function makeHome(over: { on?: boolean } = {}) {
  const home = tmp('tsbx-home-')
  const cfg = { ...loadExampleConfig('default'), ...(over.on ? { os_sandbox: true } : {}) }
  writeFileSync(join(home, 'config.json'), JSON.stringify(cfg), { mode: 0o600 })
  writeFileSync(join(home, 'devices.json'), '{}')
  writeFileSync(join(home, 'bridge.key'), 'k')
  mkdirSync(join(home, 'secrets'))
  writeFileSync(join(home, 'secrets', 'item'), 's')
  mkdirSync(join(home, 'launch'))
  writeFileSync(join(home, 'launch', 'run.sh'), '#!/bin/sh\n')
  writeFileSync(join(home, 'supervisor.json'), '{}')
  // the lock needs the guards for Main (they carry the deny on the lock's own files)
  if (over.on) {
    mkdirSync(join(home, 'guards'))
    writeFileSync(join(home, 'guards', 'settings.json'), '{}')
  }
  return home
}
const folderOf = () => tmp('tsbx-folder-')
const noOwner = () => []

describe('the settings it builds', () => {
  test('locked sandbox; the home is not writable and its protected names are denied; secrets and the key are unreadable', () => {
    const home = makeHome()
    const folder = folderOf()
    const p = osSandboxSettings({ talosHome: home, userHome: '/home/alex', folder, platform: 'linux' })
    expect(p.sandbox.enabled).toBe(true)
    expect(p.sandbox.failIfUnavailable).toBe(true)
    expect(p.sandbox.allowUnsandboxedCommands).toBe(false)
    expect(p.sandbox.filesystem.allowWrite).toEqual([]) // the home is NOT writable from a session
    expect(p.sandbox.filesystem.denyWrite).toContain(join(home, 'config.json'))
    expect(p.sandbox.filesystem.denyWrite).toContain(join(home, 'launch'))
    expect(p.sandbox.filesystem.denyWrite).toContain(join(home, 'sandbox'))
    expect(p.sandbox.filesystem.denyRead).toContain(join(home, 'secrets'))
    expect(p.sandbox.filesystem.denyRead).toContain(join(home, 'bridge.key'))
    expect(p.sandbox.filesystem.denyRead).toContain(join(home, 'sdk-host/login-env.json'))
    expect(p.sandbox.filesystem.denyRead).toContain(join(home, 'workers'))
    // a file the session may read stays readable
    expect(p.sandbox.filesystem.denyRead).not.toContain(join(home, 'config.json'))
  })

  test('a Library/Keychains that is itself a link: the rule names the folder it leads to (a link name is not enforced)', () => {
    const userHome = tmp('tsbx-user-')
    mkdirSync(join(userHome, 'Library', 'Moved'), { recursive: true })
    symlinkSync(join(userHome, 'Library', 'Moved'), join(userHome, 'Library', 'Keychains'))
    const p = osSandboxSettings({ talosHome: makeHome(), userHome, folder: folderOf(), platform: 'darwin' })
    expect(p.sandbox.filesystem.denyRead).toContain(join(userHome, 'Library', 'Moved'))
    expect(p.sandbox.filesystem.denyRead).not.toContain(join(userHome, 'Library', 'Keychains'))
  })

  test('a sandbox/ folder planted as a symlink is never written through', () => {
    const home = makeHome({ on: true })
    const other = tmp('tsbx-else-')
    symlinkSync(other, join(home, 'sandbox'))
    const r = prepareOsSandbox(
      { talosHome: home, userHome: '/home/alex', folder: folderOf() },
      { ownerExcludes: noOwner },
    )
    expect('refusal' in r && r.refusal).toMatch(/symbolic link/)
    expect(readdirSync(other)).toEqual([])
  })
})

describe('the preflight: every protected file has one name', () => {
  test('a link where a thread’s hook-card.json belongs is refused; the plain file is not', () => {
    const home = makeHome()
    const file = join(home, 'workers', 'trip', 'hook-card.json')
    mkdirSync(join(home, 'workers', 'trip'), { recursive: true })
    writeFileSync(file, '{}\n')
    expect(osSandboxPreflight(home)).toBeNull()
    rmSync(file)
    const real = join(tmp('tsbx-else-'), 'real.json')
    writeFileSync(real, '{}\n')
    symlinkSync(real, file)
    expect(osSandboxPreflight(home)).toBe('workers/trip/hook-card.json is a symbolic link; remove it, then start again')
  })
})

describe('Main’s launch', () => {
  const run = (home: string, args: string[], folder: string) =>
    mainLaunchArgs(args, home, { cwd: folder, userHome: '/home/alex', ownerExcludes: noOwner })

  test('switch on, no guards installed: Main is not started (the guards carry the deny on the lock’s own files), and nothing is written', () => {
    const home = makeHome({ on: true })
    rmSync(join(home, 'guards'), { recursive: true })
    const r = run(home, ['--x'], folderOf())
    expect(r.refusal).toContain('needs the guards installed')
    expect(r.args).toEqual(['--x'])
    expect(existsSync(join(home, 'guards'))).toBe(false)
    expect(existsSync(join(home, 'sandbox'))).toBe(false)
    // talos-app start says the same
    expect(withGuardsSettings(['--x'], home, folderOf()).refusal).toContain('needs the guards installed')
  })

  test('switch on, guards installed: the private launch file carries it beside the guards', () => {
    const home = makeHome({ on: true })
    writeFileSync(join(home, 'guards', 'settings.json'), '{"permissions":{"deny":["Bash(rm:*)"]}}')
    const r = run(home, [], folderOf())
    expect(r.refusal).toBeUndefined()
    expect(r.args).toEqual([
      '--settings',
      mainLaunchPath(home),
      '--strict-mcp-config',
      `--mcp-config=${join(home, 'guards', 'main-mcp.json')}`,
    ])
    const o = JSON.parse(readFileSync(mainLaunchPath(home), 'utf8'))
    expect(o.sandbox.enabled).toBe(true)
    expect(o.sandbox.failIfUnavailable).toBe(true)
    expect(o.sandbox.allowUnsandboxedCommands).toBe(false)
    expect(o.permissions.deny).toContain('Bash(rm:*)')
  })
})

describe('talos-app sandbox on|off|status', () => {
  const envOf = (home: string) => loadEnv({ TALOS_APP_HOME: home } as Record<string, string>)

  test('lock on: refused for the agent with the one sentence, allowed in a terminal; lock off: allowed', () => {
    const home = makeHome()
    const env = envOf(home)
    const gate = (argv: string[], terminal = false) =>
      agentCliRefusal(env, argv, { terminal, raw: {}, cwd: tmp('tsbx-c-') })
    // off the lock: `on` and `status` need nothing else; `off` weakens a lock, so it also needs the message history (outside-text check)
    expect(gate(['sandbox', 'on'])).toBeUndefined()
    expect(gate(['sandbox', 'status'])).toBeUndefined()
    expect(gate(['sandbox', 'off'])).toMatch(/message history is missing/)
    expect(gate(['sandbox', 'off'], true)).toBeUndefined()
    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...loadExampleConfig('default'), settings_lock: true }))
    for (const a of ['on', 'off', 'status']) {
      expect(gate(['sandbox', a])).toBe(SETTINGS_LOCKED)
      expect(gate(['sandbox', a], true)).toBeUndefined()
    }
  })
})

// the Talos homes of these tests sit in a temp folder: no folder besides the session's counts as one a session can write
beforeAll(() => {
  launchDefaults.writableRoots = []
})
afterAll(() => {
  launchDefaults.writableRoots = undefined
})
