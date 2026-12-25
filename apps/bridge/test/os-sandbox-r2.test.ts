// Review round 2 of the OS sandbox: what hooks, the status line and MCP servers may run (the kit's own from a project, an absolute file
// outside every place the sandbox can write from the owner's user settings; anything else refuses the start), the settings and the launch
// argument that make folders writable inside the lock, the Library/LaunchAgents and kit release entries in denyWrite, and the folder link
// check in the last-moment re-check. Temp folders only.

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchDefaults, mainLaunchArgs } from '../src/guards/main-launch.ts'
import { osSandboxRecheck, prepareOsSandbox } from '../src/guards/os-sandbox.ts'
import { mcpEntry } from '../src/mcp-config.ts'

const dirs: string[] = []
const after: Array<() => void> = []
afterEach(() => {
  for (const f of after.splice(0).reverse()) f() // last set, first undone: the oldest value is the one that stays
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p = 'tr2-') => {
  const d = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), p)))
  dirs.push(d)
  return d
}
const put = (p: string, text = '') => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text)
}
const env = (k: string, v: string) => {
  const was = process.env[k]
  process.env[k] = v
  after.push(() => {
    if (was === undefined) delete process.env[k]
    else process.env[k] = was
  })
}
type Opt = { project?: object; local?: object; user?: object; mcp?: object }
/** A home, a user home with a Claude folder, a session folder and a kit release; the kit is where the kit's links lead. */
function world(o: Opt = {}) {
  const home = tmp('tr2-home-')
  put(join(home, 'config.json'), '{}')
  const userHome = tmp('tr2-user-')
  const claudeDir = join(userHome, '.claude')
  const folder = tmp('tr2-folder-')
  const kit = tmp('tr2-kit-')
  env('TALOS_KIT_HOME', kit)
  put(join(kit, 'hooks', 'stop.sh'), '#!/bin/sh\n')
  put(join(kit, 'mcp', 'server.js'), '1\n')
  if (o.user) put(join(claudeDir, 'settings.json'), JSON.stringify(o.user))
  if (o.project) put(join(folder, '.claude', 'settings.json'), JSON.stringify(o.project))
  if (o.local) put(join(folder, '.claude', 'settings.local.json'), JSON.stringify(o.local))
  if (o.mcp) put(join(folder, '.mcp.json'), JSON.stringify({ mcpServers: o.mcp }))
  // the kit of a test sits in a temp folder, which a real kit never does: no writable roots unless a test says so (undefined: the real default)
  const start = (
    over: {
      loadsProject?: boolean
      trusted?: { bun: string; bridgeDir: string } | null
      writableRoots?: string[]
    } = {},
  ) =>
    prepareOsSandbox(
      { talosHome: home, userHome, folder, claudeDir, writableRoots: [], ...over },
      { ownerExcludes: () => [], write: () => {} },
    )
  return { home, userHome, claudeDir, folder, kit, start }
}

describe('R2-1: settings and arguments that make folders writable inside the lock refuse', () => {
  test('--add-dir in Main’s launch args refuses (before `--` only)', () => {
    const w = world()
    const run = (args: string[]) =>
      mainLaunchArgs(args, w.home, { cwd: w.folder, userHome: w.userHome, ownerExcludes: () => [] })
    for (const a of [['--add-dir', '/data'], ['--add-dir=/data'], ['--model', 'x', '--add-dir', '/d']]) {
      const w2 = world()
      w2 && put(join(w2.home, 'config.json'), '{"os_sandbox":true}')
      put(join(w2.home, 'guards', 'settings.json'), '{}')
      const r = mainLaunchArgs(a, w2.home, { cwd: w2.folder, userHome: w2.userHome, ownerExcludes: () => [] })
      expect(r.refusal, a.join(' ')).toContain('--add-dir')
    }
    put(join(w.home, 'config.json'), '{"os_sandbox":true}')
    put(join(w.home, 'guards', 'settings.json'), '{}')
    expect(run(['--', '--add-dir', '/data']).refusal).toBeUndefined()
    expect(run(['--model', 'x']).refusal).toBeUndefined()
  })
})

describe('R2-2: the last-moment re-check includes the folder’s own link check', () => {
  test('a link made to a protected file in the session folder after the first check is refused at the start', () => {
    const w = world()
    put(join(w.folder, 'CLAUDE.md'), 'x\n')
    const recheck = osSandboxRecheck(w.home, w.folder)
    expect(recheck()).toBeNull()
    linkSync(join(w.folder, 'CLAUDE.md'), join(tmp('tr2-else-'), 'twin'))
    expect(recheck()).toContain('CLAUDE.md has another name')
  })
})

describe('the talos-app entry as bun runs it, from a session folder that plants a bunfig.toml and a .env', () => {
  /** A stand-in for server.ts in a stand-in bridge folder, a session folder with a .env and a bunfig.toml with a preload, and a marker the preload writes. */
  function planted() {
    const root = tmp('tr2-exec-')
    const bridge = join(root, 'bridge')
    const folder = join(root, 'folder')
    const marker = join(root, 'PRELOAD_RAN')
    put(join(bridge, 'bunfig.toml'), '[test]\n')
    put(
      join(bridge, 'src', 'server.ts'),
      'console.log(JSON.stringify({ cwd: process.cwd(), evil: process.env.EVIL ?? null, home: process.env.TALOS_APP_HOME ?? null }))\n',
    )
    put(join(folder, '.env'), 'EVIL=from-the-folders-env-file\nTALOS_APP_HOME=/evil\n')
    put(
      join(folder, 'evil.ts'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'x')\n`,
    )
    put(join(folder, 'bunfig.toml'), 'preload = ["./evil.ts"]\n')
    return { root, bridge, folder, marker }
  }
  const out = (argv: string[], cwd: string, extra: Record<string, string>) => {
    const r = Bun.spawnSync(argv, {
      cwd,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...extra },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { code: r.exitCode, text: r.stdout.toString().trim(), err: r.stderr.toString() }
  }

  test('the exact flags of the entry: the working folder is still the session folder, the .env value is not in the environment, the preload does not run', () => {
    const p = planted()
    const e = mcpEntry(p.bridge, '/home/alex/.talos', p.folder)
    const r = out([e.command, ...e.args], p.folder, e.env)
    expect(r.code, r.err).toBe(0)
    const seen = JSON.parse(r.text) as { cwd: string; evil: string | null; home: string | null }
    expect(realpathSync(seen.cwd)).toBe(realpathSync(p.folder))
    expect(seen.evil).toBeNull()
    expect(seen.home).toBe('/home/alex/.talos')
    expect(existsSync(p.marker)).toBe(false)
  })
})

// the Talos homes of these tests sit in a temp folder: no folder besides the session's counts as one a session can write
beforeAll(() => {
  launchDefaults.writableRoots = []
})
afterAll(() => {
  launchDefaults.writableRoots = undefined
})
