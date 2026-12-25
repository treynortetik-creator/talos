// With the extra lock on, Main and every thread start with `--strict-mcp-config` and an MCP file Talos writes itself (guards/os-sandbox-mcp.ts,
// supervisor/locked-mcp.ts): the owner's servers, each one checked, in a place a session can neither read nor write. With the lock off nothing
// changes. Throwaway trees and fake programs; nothing is started. Fictional servers and fake secrets only.
import { afterAll, afterEach, beforeAll, test as bunTest, describe, expect } from 'bun:test'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { denyingComputerUse, mainLaunchArgs, quietingNotices } from '../src/guards/main-launch.ts'
import { osSandboxSettings } from '../src/guards/os-sandbox.ts'
import { mcpLauncherPath } from '../src/guards/os-sandbox-mcp.ts'
import { mcpEntry } from '../src/mcp-config.ts'
import { sayLaunch } from '../src/supervisor/launch-notes.ts'
import { fsProbe } from '../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../src/supervisor/workers-wiring.ts'
import { lockRecord } from './lock-record.ts'
import { cleanupReleases, sealedRelease } from './supervisor/kit-release-fixture.ts'

afterAll(cleanupReleases)
// every test here starts from the record of Talos's own bridge: with none (the clone sits in a temp folder) they all skip, and say why
const { record: bridgeRecord, reason: noRecord } = lockRecord()
if (noRecord) console.warn(`skipping the lock tests: ${noRecord}`)
const test = noRecord ? bunTest.skip : bunTest // skip: with no record of the bridge every lock test skips (see above)
// a Mac's temp folder folds letter case, which the thread fence refuses: judged case-exact here, so the thread plans run on every machine
const realStat = fsProbe.stat
beforeAll(() => {
  fsProbe.stat = () => null
})
afterAll(() => {
  fsProbe.stat = realStat
})

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

// biome-ignore lint/suspicious/noExplicitAny: parsed JSON read in the assertions
type Json = Record<string, any>
const SECRET = 'ghp_FICTIONAL_SECRET_0123456789'
const put = (p: string, text: string | object = '') => {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, typeof text === 'string' ? text : JSON.stringify(text))
}

type W = Record<'root' | 'userHome' | 'claudeDir' | 'talosHome' | 'agent' | 'work' | 'trip' | 'bin' | 'shared', string>

/** A tree: the owner's home, the Talos home, the agent folder (Main's), a thread folder, fake programs, and a stand-in for a folder every session can write. */
function world(
  o: { lock?: boolean; user?: Json | ((w: W) => Json); project?: Json; parent?: Json; talosUnder?: string } = {},
) {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'tsbx-sm-')))
  dirs.push(root)
  const w: W = {
    root,
    userHome: join(root, 'home'),
    claudeDir: join(root, 'home', '.claude'),
    talosHome: o.talosUnder ? join(root, o.talosUnder, 'talos') : join(root, 'talos'),
    agent: join(root, 'work', 'agent'),
    work: join(root, 'work'),
    trip: join(root, 'home', 'trip'),
    bin: join(root, 'bin'),
    shared: join(root, 'shared'),
  }
  for (const d of [w.userHome, w.claudeDir, w.talosHome, w.agent, w.trip, w.bin, w.shared])
    mkdirSync(d, { recursive: true })
  for (const p of [
    'npx',
    'uvx',
    'bunx',
    'pnpx',
    'bun',
    'node',
    'npm',
    'pnpm',
    'yarn',
    'uv',
    'pipx',
    'python3',
    'bash',
    'env',
    'serverbin',
    'zoom',
  ]) {
    put(join(w.bin, p), '#!/bin/sh\nexit 0\n')
    chmodSync(join(w.bin, p), 0o755)
  }
  put(join(w.talosHome, 'config.json'), o.lock === false ? '{}' : '{"os_sandbox":true}')
  // the guards, which the lock needs for Main (they carry the deny on the lock's own files)
  if (o.lock !== false) put(join(w.talosHome, 'guards', 'settings.json'), { permissions: { deny: [] } })
  const b = bridgeRecord as { bun: string; bridgeDir: string }
  put(join(w.agent, '.mcp.json'), {
    mcpServers: { 'talos-app': mcpEntry(b.bridgeDir, w.talosHome, w.agent, b.bun), ...(o.project ?? {}) },
  })
  put(join(w.trip, 'x.txt'), 'x')
  if (o.user) put(join(w.userHome, '.claude.json'), typeof o.user === 'function' ? o.user(w) : o.user)
  if (o.parent) put(join(w.work, '.mcp.json'), { mcpServers: o.parent })
  return w
}
const env = (w: W, over: Record<string, string> = {}) => ({ PATH: w.bin, HOME: w.userHome, ...over })
const main = (w: W, flags: string[] = ['--x'], over: Record<string, string> = {}) =>
  mainLaunchArgs(flags, w.talosHome, {
    cwd: w.agent,
    userHome: w.userHome,
    claudeDir: w.claudeDir,
    env: env(w, over),
    writableRoots: [w.shared],
    ownerExcludes: () => [],
  })
const mainFile = (w: W) => join(w.talosHome, 'guards', 'main-mcp.json')
const fileOf = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: Record<string, Json> }
const npx = (extra: Json = {}) => ({ command: 'npx', args: ['-y', 'pkg'], ...extra })

describe('with the lock off nothing changes', () => {
  test('Main: the same arguments as before, and no MCP file, launcher or working folder', () => {
    const w = world({ lock: false, user: { mcpServers: { a: npx() } } })
    const r = main(w)
    expect(r).toEqual({
      args: ['--settings', JSON.stringify(quietingNotices(denyingComputerUse({}))), '--x'],
      warnings: [],
    })
    expect(existsSync(join(w.talosHome, 'guards'))).toBe(false)
    expect(existsSync(join(w.talosHome, 'sandbox'))).toBe(false)
  })

  test('a thread, with and without a list: today’s file in workers/<id>/mcp, today’s flags, nothing in guards', () => {
    const w = world({ lock: false, user: { mcpServers: { a: npx() } } })
    const none = threadPlan(w, { lock: false })
    expect(none.argv).not.toContain('--strict-mcp-config')
    const listed = threadPlan(w, { lock: false, allow: ['a'] })
    expect(listed.argv).toContain('--strict-mcp-config')
    expect(listed.argv).toContain(`--mcp-config=${join(w.talosHome, 'workers', 'trip', 'mcp', 'mcp.json')}`)
    expect(listed.argv).toContain('--no-chrome')
    // the owner's own rules file stays out of reach with the lock off too
    expect(listed.settings.permissions.deny).toContain(`Edit(/${join(w.claudeDir, '.config.json')})`)
    // the file is the plan's compact text, with the server as the owner wrote it
    expect(fileOf(join(w.talosHome, 'workers', 'trip', 'mcp', 'mcp.json')).mcpServers.a).toEqual(npx())
    expect(existsSync(join(w.talosHome, 'guards'))).toBe(false)
  })
})

describe('Main with the lock on', () => {
  test('is strict, with a 0600 file of the owner’s user, local, approved parent and plugin servers and talos-app', () => {
    const w = world({
      user: (x) => ({
        mcpServers: { github: npx({ env: { GITHUB_TOKEN: SECRET } }) },
        projects: {
          [x.agent]: {
            mcpServers: { loc: { type: 'http', url: 'https://example.invalid/loc' } },
            enabledMcpjsonServers: ['par'],
          },
        },
      }),
      parent: {
        par: { type: 'http', url: 'https://example.invalid/par' },
        nope: { type: 'http', url: 'https://example.invalid/n' },
      },
    })
    installPlugin(w, { 'zoom@market': true }, { 'zoom-mcp': { command: '${CLAUDE_PLUGIN_ROOT}/bin/zoom' } })
    const r = main(w)
    expect(r.refusal).toBeUndefined()
    expect(r.args[0]).toBe('--settings')
    expect(r.args.slice(2)).toEqual(['--strict-mcp-config', `--mcp-config=${mainFile(w)}`, '--x'])
    expect(lstatSync(mainFile(w)).mode & 0o777).toBe(0o600)
    const f = fileOf(mainFile(w))
    expect(Object.keys(f.mcpServers)).toEqual(['github', 'loc', 'par', 'plugin:zoom:zoom-mcp', 'talos-app'])
    expect(f.mcpServers['plugin:zoom:zoom-mcp']?.env.CLAUDE_PLUGIN_ROOT).toContain('/zoom/1.0.0')
    expect(f.mcpServers.github?.env.GITHUB_TOKEN).toBe(SECRET)
    // the canonical text: keys sorted at every level, 2-space indent, a trailing newline
    const text = readFileSync(mainFile(w), 'utf8')
    expect(text).toBe(`${JSON.stringify(sortDeep(JSON.parse(text)), null, 2)}\n`)
    // a session can neither read nor write the guards folder it is in
    const p = osSandboxSettings({ talosHome: w.talosHome, userHome: w.userHome, folder: w.agent, platform: 'linux' })
    expect(p.sandbox.filesystem.denyRead).toContain(join(realpathSync(w.talosHome), 'guards'))
    expect(p.sandbox.filesystem.denyWrite).toContain(join(realpathSync(w.talosHome), 'guards'))
  })

  test('the tools the owner added from the app are in the locked file, checked like his own, and one that sets a loader is left out', () => {
    const w = world({ user: { mcpServers: { github: npx() } } })
    put(join(w.talosHome, 'mcp-added.json'), {
      v: 1,
      servers: [
        {
          name: 'example-notes',
          type: 'http',
          url: 'https://tools.example.test/mcp',
          headers: { Authorization: `Bearer ${SECRET}` },
        },
        { name: 'example-files', type: 'stdio', command: 'npx', args: ['-y', 'example-files-server'], env: {} },
        { name: 'example-loader', type: 'stdio', command: 'node', args: ['a'], env: { NODE_OPTIONS: '--require x' } },
      ],
    })
    const r = main(w)
    expect(r.refusal).toBeUndefined()
    expect(r.args).toContain('--strict-mcp-config')
    const f = fileOf(mainFile(w))
    expect(Object.keys(f.mcpServers)).toEqual(['example-files', 'example-notes', 'github', 'talos-app'])
    expect(f.mcpServers['example-notes']?.headers.Authorization).toBe(`Bearer ${SECRET}`)
    expect(r.mcp?.leftOut).toEqual(['example-loader'])
    expect(lstatSync(mainFile(w)).mode & 0o777).toBe(0o600)
  })

  test('a .git pointer that cannot be followed refuses the start', () => {
    const w = world()
    put(join(w.agent, '.git'), 'gitdir: /nowhere/at/all\n')
    expect(main(w).refusal).toContain('.git')
  })

  test('a bad talos-app entry refuses the start; so does a link at the file’s path', () => {
    const w = world()
    put(join(w.agent, '.mcp.json'), { mcpServers: { 'talos-app': { command: '/elsewhere/bun', args: ['x'] } } })
    expect(main(w).refusal).toContain('talos-app')
    const v = world()
    mkdirSync(join(v.talosHome, 'guards'), { recursive: true })
    symlinkSync(join(v.root, 'elsewhere.json'), mainFile(v))
    expect(main(v).refusal).toContain('link')
    expect(existsSync(join(v.root, 'elsewhere.json'))).toBe(false)
  })

  test('a file swapped between the plan and the start: the last check refuses', () => {
    const w = world({ user: { mcpServers: { a: npx() } } })
    const r = main(w)
    expect(r.recheck?.()).toBeNull()
    writeFileSync(mainFile(w), '{"mcpServers":{}}\n')
    expect(r.recheck?.()).toContain('changed after it was written')
    main(w)
    expect(r.recheck?.()).toBeNull()
    linkSync(mainFile(w), join(w.root, 'second-name'))
    expect(r.recheck?.()).toContain('another name')
  })

  test('the owner’s --mcp-config and --strict-mcp-config are folded into Talos’s file and taken out of the arguments, with a note', () => {
    const w = world()
    put(join(w.root, 'mine.json'), { mcpServers: { mine: npx() } })
    const r = main(w, [
      '--a',
      '--strict-mcp-config',
      '--mcp-config',
      join(w.root, 'mine.json'),
      '--x',
      '--',
      '--mcp-config',
      'prompt',
    ])
    expect(r.args.filter((a) => a.startsWith('--mcp-config') || a === '--strict-mcp-config')).toEqual([
      '--strict-mcp-config',
      `--mcp-config=${mainFile(w)}`,
      '--mcp-config',
    ])
    expect(r.args.slice(-5)).toEqual(['--a', '--x', '--', '--mcp-config', 'prompt'])
    expect(Object.keys(fileOf(mainFile(w)).mcpServers)).toEqual(['mine', 'talos-app'])
    expect(r.mcp?.notes.join(' ')).toContain('folded')
    const inline = main(w, [`--mcp-config={"mcpServers":{"inl":{"type":"http","url":"https://example.invalid/i"}}}`])
    expect(inline.args.some((a) => a.includes('inl'))).toBe(false)
    expect(Object.keys(fileOf(mainFile(w)).mcpServers)).toEqual(['inl', 'talos-app'])
  })

  test('a secret in an argument or in the env never appears in a warning, a note, an audit line or the owner’s notice', () => {
    const w = world({
      user: (x) => ({
        mcpServers: {
          leak: {
            command: 'node',
            args: [`--token=${SECRET}`, join(x.agent, 'x'), join(x.shared, `${SECRET}.js`)],
            env: { NODE_OPTIONS: SECRET, A_TOKEN: SECRET },
          },
        },
      }),
    })
    const r = main(w)
    expect(r.mcp?.leftOut).toEqual(['leak'])
    const said: string[] = []
    sayLaunch(r, { audit: (e, f) => said.push(JSON.stringify([e, f])), tell: (e) => said.push(JSON.stringify(e)) })
    said.push(...r.warnings, ...(r.mcp?.notes ?? []))
    expect(said.join('\n')).toContain('leak')
    expect(said.join('\n')).not.toContain(SECRET)
    expect(JSON.stringify(r)).not.toContain(SECRET)
  })
})

describe('a thread with the lock on', () => {
  test('with a list: a server that fails the check lands in refused and stays out of the file; the rest is as before', () => {
    const w = world({
      user: { mcpServers: { good: npx(), bad: { command: 'env', args: ['X=1', 'node'] }, unlisted: npx() } },
    })
    const p = threadPlan(w, { lock: true, allow: ['good', 'bad'] })
    expect(p.mcpLeftOut).toEqual({ missing: [], refused: ['bad'] })
    const file = fileOf(lockedThreadFile(w))
    expect(Object.keys(file.mcpServers)).toEqual(['good', 'talos-app'])
    expect(p.argv).toContain('--no-chrome')
    expect(p.argv).toContain(`--mcp-config=${lockedThreadFile(w)}`)
    // not the readable workers/<id>/mcp/mcp.json
    expect(existsSync(join(w.talosHome, 'workers', 'trip', 'mcp', 'mcp.json'))).toBe(false)
    expect(lstatSync(lockedThreadFile(w)).mode & 0o777).toBe(0o600)
  })

  test('without a list: strict with every server of the owner, and no deny rule, no --no-chrome, no connectors variable', () => {
    const w = world({ user: { mcpServers: { a: npx(), b: npx() } } })
    const p = threadPlan(w, { lock: true })
    expect(p.argv.slice(p.argv.indexOf('--strict-mcp-config'))[1]).toBe(`--mcp-config=${lockedThreadFile(w)}`)
    expect(p.argv).not.toContain('--no-chrome')
    expect(Object.keys(fileOf(lockedThreadFile(w)).mcpServers)).toEqual(['a', 'b', 'talos-app'])
    // no rule about the owner's servers; Nyx's own tools are denied until the owner adds them
    expect(
      ((p.settings.permissions?.deny ?? []) as string[]).filter(
        (r) => r.startsWith('mcp__') && r !== 'mcp__talos-nyx__*',
      ),
    ).toEqual([])
    expect(p.settings.disableClaudeAiConnectors).toBeUndefined()
    expect(p.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBeUndefined()
  })

  test('a bad talos-app entry refuses the start', () => {
    const w = world()
    put(join(w.agent, '.mcp.json'), { mcpServers: { 'talos-app': { command: '/elsewhere/bun', args: ['x'] } } })
    expect(() => threadPlan(w, { lock: true })).toThrow(/talos-app/)
  })

  test('a file swapped between the plan and the start: the launch’s last check refuses', () => {
    const w = world({ user: { mcpServers: { a: npx() } } })
    const p = threadPlan(w, { lock: true })
    expect(p.beforeStart?.()).toBeNull()
    writeFileSync(lockedThreadFile(w), '{}\n')
    expect(p.beforeStart?.()).toContain('changed after it was written')
  })
})

// ---- review fixes ---------------------------------------------------------------------------------------------------------------------

/** The configured thread folders of config.json (what Main reads to know where another session can write). */
const configure = (w: W, folders: string[]) =>
  put(join(w.talosHome, 'config.json'), {
    os_sandbox: true,
    threads: folders.map((cwd, n) => ({ id: `t${n}`, kind: 'thread', session_opts: { cwd } })),
  })

describe('review: a project .mcp.json that a session can write is not read', () => {
  test('a planted child/.mcp.json is left out and named, even with enableAllProjectMcpServers', () => {
    const w = world({ user: { mcpServers: { a: npx() } } })
    const parent = join(w.userHome, 'work')
    const child = join(parent, 'child')
    put(join(child, '.mcp.json'), { mcpServers: { planted: { command: 'node', args: ['/opt/x.js'] } } })
    put(join(w.claudeDir, 'settings.json'), { enableAllProjectMcpServers: true })
    const said: string[] = []
    const p = threadPlan(w, {
      lock: true,
      cwd: child,
      threadFolders: [parent],
      audit: (e, f) => said.push(`${e} ${JSON.stringify(f)}`),
    })
    expect(Object.keys(fileOf(lockedThreadFile(w)).mcpServers)).toEqual(['a', 'talos-app'])
    expect(said.join('\n')).toContain('mcp_left_out')
    expect(said.join('\n')).toContain('planted')
    expect(p.lockNote).toContain('planted')
  })

  test('the session’s own top-level .mcp.json is read (the sandbox keeps it unwritable) unless another session’s folder holds it', () => {
    const w = world({ project: { own: { type: 'http', url: 'https://example.invalid/o' } } })
    put(join(w.userHome, '.claude.json'), { projects: { [w.agent]: { enabledMcpjsonServers: ['own'] } } })
    main(w)
    expect(Object.keys(fileOf(mainFile(w)).mcpServers)).toEqual(['own', 'talos-app'])
    configure(w, [w.work]) // a thread works in a folder that contains the agent folder: it can write that file
    expect(main(w).mcp?.leftOut).toEqual(['own'])
  })
})

describe('review: every folder another session can write is writable', () => {
  test('a thread: another thread’s folder and the agent folder count too, and the thread ceiling is unchanged', () => {
    const w = world()
    const mine = join(w.userHome, 'other-thread')
    put(join(mine, 'srv.js'), '1')
    put(join(w.agent, 'a.js'), '1')
    put(join(w.userHome, '.claude.json'), {
      mcpServers: {
        s: { command: 'node', args: [join(mine, 'srv.js')] },
        t: { command: 'node', args: [join(w.agent, 'a.js')] },
        ok: npx(),
      },
    })
    threadPlan(w, { lock: true, threadFolders: [mine] })
    expect(Object.keys(fileOf(lockedThreadFile(w)).mcpServers)).toEqual(['ok', 'talos-app'])
  })
})

describe('round 3: a config.json that cannot be read does not leave Main with no other folders', () => {
  test('a locked Main start is refused while it cannot be read (the lock is kept on from its last good reading)', () => {
    const w = world()
    expect(main(w).refusal).toBeUndefined()
    writeFileSync(join(w.talosHome, 'config.json'), '{"threads": [ {"id": "t0", ')
    const r = main(w)
    expect(r.refusal).toContain('config.json')
    expect(r.refusal).toContain('other sessions')
  })
})

describe('round 4: the live-session check has no venv gap', () => {
  test('a venv python inside the folder Main’s server runs from: the new thread’s start is refused (PROJ/.venv)', () => {
    const w = world()
    const proj = join(w.userHome, 'projv')
    put(join(proj, '.venv', 'bin', 'python'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(proj, '.venv', 'bin', 'python'), 0o755)
    put(join(w.userHome, '.claude.json'), {
      mcpServers: { venvsrv: { command: join(proj, '.venv', 'bin', 'python'), args: ['-m', 'pkg'] } },
    })
    expect(main(w).mcp?.leftOut).toEqual([])
    let line = ''
    try {
      threadPlan(w, { lock: true, cwd: proj, threadFolders: [proj] })
    } catch (e) {
      line = (e as Error).message
    }
    expect(line).toContain('venvsrv')
    expect(line).toContain('Main')
    expect(line).not.toContain('.venv')
  })

  test('a planned path whose parent folder is a link into the new thread’s folder counts, though the file is not there', () => {
    const w = world()
    const proj = join(w.userHome, 'projl')
    mkdirSync(proj, { recursive: true })
    symlinkSync(proj, join(w.userHome, 'projlink'))
    put(join(w.talosHome, 'guards', 'main-mcp.json'), {
      mcpServers: {
        later: { command: mcpLauncherPath(w.talosHome), args: ['/', '--', join(w.userHome, 'projlink', 'not-yet')] },
      },
    })
    let line = ''
    try {
      threadPlan(w, { lock: true, cwd: proj, threadFolders: [proj] })
    } catch (e) {
      line = (e as Error).message
    }
    expect(line).toContain('later')
  })

  test('a config.json that cannot be read refuses the thread start (it cannot tell which sessions run)', () => {
    const w = world()
    writeFileSync(join(w.talosHome, 'config.json'), '{ nope')
    let line = ''
    try {
      threadPlan(w, { lock: true })
    } catch (e) {
      line = (e as Error).message
    }
    expect(line).toContain('config.json cannot be read')
    expect(line).toContain('this thread')
  })
})

describe('round 3: a thread folder added after other sessions started', () => {
  test('a new thread start is refused when a live session’s planned server lies inside its folder; the line names the server and the session, never a command', () => {
    const w = world()
    const proj = join(w.userHome, 'proj')
    put(join(proj, 'tool.js'), '1')
    put(join(w.userHome, '.claude.json'), {
      mcpServers: { planned: { command: 'node', args: [join(proj, 'tool.js')] } },
    })
    expect(main(w).mcp?.leftOut).toEqual([])
    expect(Object.keys(fileOf(mainFile(w)).mcpServers)).toContain('planned')
    // the owner now configures a thread in proj: that thread could rewrite the script Main's server runs
    let line = ''
    try {
      threadPlan(w, { lock: true, cwd: proj, threadFolders: [proj] })
    } catch (e) {
      line = (e as Error).message
    }
    expect(line).toContain('planned')
    expect(line).toContain('Main')
    expect(line).not.toContain('tool.js')
    expect(line).not.toContain('node')
    // a thread whose folder holds none of it starts
    expect(() => threadPlan(w, { lock: true })).not.toThrow()
  })
})

describe('review: Main’s file tools may not edit what the lock reads servers from', () => {
  test('the launch file denies Edit and Write of .claude.json, the legacy .config.json and settings.json', () => {
    const w = world()
    main(w)
    const o = JSON.parse(readFileSync(join(w.talosHome, 'guards', 'main-launch.json'), 'utf8'))
    const deny: string[] = o.permissions.deny
    for (const f of [
      join(w.userHome, '.claude.json'),
      join(w.claudeDir, '.config.json'),
      join(w.claudeDir, 'settings.json'),
    ])
      expect(deny).toContain(`Edit(/${f})`) // Claude Code's Edit rule covers every file-editing tool
  })
})

describe('review: a .git pointer cannot lend another session’s folder to a session', () => {
  test('only roots outside every folder a session can write grant local servers', () => {
    const w = world()
    const victim = join(w.userHome, 'victim-thread')
    mkdirSync(join(victim, '.git', 'worktrees', 'x'), { recursive: true })
    put(join(victim, '.git', 'worktrees', 'x', 'commondir'), '../..\n')
    put(join(w.agent, '.git'), `gitdir: ${join(victim, '.git', 'worktrees', 'x')}\n`)
    put(join(w.userHome, '.claude.json'), { projects: { [victim]: { mcpServers: { stolen: npx() } } } })
    expect(main(w).refusal).toBeUndefined()
    expect(Object.keys(fileOf(mainFile(w)).mcpServers)).toContain('stolen') // nobody works in victim yet: it is an ordinary root
    configure(w, [victim])
    main(w)
    expect(Object.keys(fileOf(mainFile(w)).mcpServers)).toEqual(['talos-app'])
  })
})

describe('review: the legacy .config.json is denied to every session, lock or not', () => {
  test('a thread with the lock off still has Edit denied on it', () => {
    const w = world({ lock: false })
    const p = threadPlan(w, { lock: false })
    expect(p.settings.permissions.deny).toContain(`Edit(/${join(w.claudeDir, '.config.json')})`)
  })
})

describe('review: servers left out of a list-less thread are audited and told once per run', () => {
  test('the audit line, then one notice for a set of names, the same as Main’s', () => {
    const w = world({ user: { mcpServers: { good: npx(), onceonlybad: { command: 'env', args: ['X=1', 'node'] } } } })
    const said: string[] = []
    const first = threadPlan(w, { lock: true, audit: (e, f) => said.push(`${e} ${JSON.stringify(f)}`) })
    expect(said.join('\n')).toContain('mcp_left_out')
    expect(said.join('\n')).toContain('onceonlybad')
    expect(first.lockNote).toBe(
      'The extra lock left out this MCP server: onceonlybad (its command starts another program from its arguments)',
    )
    expect(first.mcpLeftOut).toBeUndefined()
    expect(threadPlan(w, { lock: true }).lockNote).toBeUndefined()
  })
})

describe('review: the config folder is the one in Main’s own environment', () => {
  test('CLAUDE_CONFIG_DIR from the launch environment, not from this process', () => {
    const w = world()
    const cfg = join(w.userHome, 'cfg')
    put(join(cfg, '.claude.json'), { mcpServers: { fromcfg: npx() } })
    const was = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = join(w.userHome, 'not-the-one')
    try {
      const r = mainLaunchArgs(['--x'], w.talosHome, {
        cwd: w.agent,
        userHome: w.userHome,
        env: env(w, { CLAUDE_CONFIG_DIR: cfg }),
        writableRoots: [w.shared],
        ownerExcludes: () => [],
      })
      expect(r.refusal).toBeUndefined()
      expect(Object.keys(fileOf(mainFile(w)).mcpServers)).toEqual(['fromcfg', 'talos-app'])
    } finally {
      if (was === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = was
    }
  })
})

// ---- helpers the tests above use ----------------------------------------------------------------------------------------------

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep)
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortDeep((v as Json)[k])]),
    )
  return v
}

/** An installed plugin set: `enabled` is the owner's enabledPlugins; zoom's own servers are `servers`; evil's folder is where a session can write. */
function installPlugin(w: W, enabled: Record<string, boolean>, servers: Json) {
  const rec = (p: string) => [{ scope: 'user', installPath: p, version: '1.0.0' }]
  const cache = (n: string) => join(w.claudeDir, 'plugins', 'cache', 'market', n, '1.0.0')
  const plugins: Json = {}
  for (const k of Object.keys(enabled))
    plugins[k] = rec(k.startsWith('evil') ? join(w.shared, 'evil', '1.0.0') : cache(k.split('@')[0] as string))
  put(join(w.claudeDir, 'plugins', 'installed_plugins.json'), { version: 2, plugins })
  put(join(w.claudeDir, 'settings.json'), { enabledPlugins: enabled })
  put(join(cache('zoom'), '.mcp.json'), { mcpServers: servers })
  put(join(cache('off'), '.mcp.json'), { mcpServers: { 'off-mcp': { command: 'node' } } })
  put(join(cache('zoom'), 'bin', 'zoom'), '#!/bin/sh\n')
  chmodSync(join(cache('zoom'), 'bin', 'zoom'), 0o755)
  put(join(w.claudeDir, 'plugins', 'cache', 'o', 'telegram', '1.0.0', '.mcp.json'), {
    mcpServers: { tg: { command: '${CLAUDE_PLUGIN_ROOT}/bin/tg' } },
  })
  plugins['telegram@claude-plugins-official'] = rec(join(w.claudeDir, 'plugins', 'cache', 'o', 'telegram', '1.0.0'))
  put(join(w.claudeDir, 'plugins', 'installed_plugins.json'), { version: 2, plugins })
  put(join(w.shared, 'evil', '1.0.0', '.mcp.json'), {
    mcpServers: { 'evil-mcp': { command: '${CLAUDE_PLUGIN_ROOT}/bin/zoom' } },
  })
}

const lockedThreadFile = (w: W) => join(w.talosHome, 'guards', 'worker-mcp', 'trip.json')

/** One planned start of the thread `trip` in `w.trip` (the planner a supervisor makes), with the lock as asked. */
function threadPlan(
  w: W,
  o: {
    lock: boolean
    allow?: string[]
    cwd?: string
    threadFolders?: string[]
    managed?: string
    mainArgs?: string[]
    audit?: (e: string, f?: Record<string, string>) => void
  },
) {
  const p = workerPlanner({
    threadFolders: () => o.threadFolders ?? [],
    kitVendor: sealedRelease(),
    talosHome: w.talosHome,
    userHome: w.userHome,
    agentDir: w.agent,
    claudeDir: w.claudeDir,
    resolveClaude: () => '/usr/bin/claude',
    mainArgs: () => o.mainArgs ?? ['--permission-mode=default'],
    managedDir: o.managed ?? join(w.root, 'no-managed-settings'),
    ...(o.audit ? { audit: o.audit } : {}),
    osSandbox: () => o.lock,
    writableRoots: [w.shared],
  })({
    thread: {
      id: 'trip',
      cwd: o.cwd ?? w.trip,
      model: 'inherit',
      effort: null,
      parentCwd: null,
      ...(o.allow ? { mcpAllow: o.allow } : {}),
    },
    sessionId: '11111111-2222-3333-4444-555555555555',
    resume: false,
    nonce: 'ab'.repeat(16),
    baseEnv: { PATH: w.bin, HOME: w.userHome },
  })
  if ('refused' in p) throw new Error(p.refused.detail)
  return {
    argv: p.launch.argv,
    env: p.launch.env,
    beforeStart: p.launch.beforeStart,
    specHash: p.specHash,
    mcpLeftOut: p.mcpLeftOut,
    lockNote: p.lockNote,
    settings: JSON.parse(p.settingsJSON) as Json,
  }
}

describe('lock 4, R1-3: the servers’ temp folder is Talos’s own, outside every folder a session can write', () => {
  test('a link or a file where the folder goes refuses the start', () => {
    const w = world({ user: { mcpServers: { a: npx() } } })
    mkdirSync(join(w.talosHome, 'guards'), { recursive: true })
    symlinkSync(w.shared, join(w.talosHome, 'guards', 'mcp-tmp'))
    expect(main(w).refusal).toContain('mcp-tmp')
    rmSync(join(w.talosHome, 'guards', 'mcp-tmp'))
    writeFileSync(join(w.talosHome, 'guards', 'mcp-tmp'), 'x')
    expect(main(w).refusal).toContain('mcp-tmp')
  })
})

describe('lock 4, R1-4: a live session’s server is judged by the same resolved paths as the path rule', () => {
  const clash = (w: W, proj: string) => {
    try {
      threadPlan(w, { lock: true, cwd: proj, threadFolders: [proj] })
    } catch (e) {
      return (e as Error).message
    }
    return ''
  }

  /** Main's locked file as the lock writes it for Nyx: the helper's words joined by a plain space, a word with a space in single quotes. */
  const nyxMain = (w: W, bridge: string, line?: string) =>
    put(mainFile(w), {
      mcpServers: {
        'talos-nyx': {
          type: 'http',
          url: 'https://nyx.example.com/mcp',
          headersHelper:
            line ??
            `${mcpLauncherPath(w.talosHome)} / -- ${join(w.bin, 'bun')} --no-env-file '--config=${bridge}/bunfig.toml' ` +
              `'${bridge}/src/nyx-agents/header-helper.ts' --home ${w.talosHome} --agent main`,
        },
      },
    })

  test('a quoted word with a space is read back whole: a thread whose folder holds the bridge folder is a clash, one elsewhere is not', () => {
    const w = world()
    const proj = join(w.userHome, 'Code Dir')
    const bridge = join(proj, 'talos', 'apps', 'bridge')
    put(join(bridge, 'src', 'nyx-agents', 'header-helper.ts'), '1')
    nyxMain(w, bridge)
    const line = clash(w, proj)
    expect(line).toContain('talos-nyx')
    expect(line).toContain('Main')
    expect(line).not.toContain('header-helper')
    expect(clash(w, w.trip)).toBe('')
  })

  test('a headersHelper line Talos did not write cannot be judged: the start is refused, never read as no paths', () => {
    const w = world()
    const bridge = join(w.root, 'elsewhere', 'bridge')
    for (const line of [
      `${w.bin}/bun 'unclosed ${bridge}/x`,
      `${w.bin}/bun a'b c'`,
      `${w.bin}/bun "${bridge}/x y"`,
      `${w.bin}/bun ${bridge}/x\\ y`,
      `${w.bin}/bun  ${bridge}/x`,
    ]) {
      nyxMain(w, bridge, line)
      const said = clash(w, w.trip)
      expect([line, said]).toEqual([line, expect.stringContaining('command line Talos cannot read')])
      expect(said).toContain('talos-nyx')
    }
  })

  test('a live session’s locked file that is there but cannot be parsed or read is a refusal, not a skip (#2038)', () => {
    const w = world()
    for (const text of [
      '{ nope',
      '',
      'null',
      '[]',
      '"x"',
      '{"mcpServers":"x"}',
      '{"mcpServers":null}',
      '{"mcpServers":[]}',
    ]) {
      put(mainFile(w), text)
      const said = clash(w, w.trip)
      expect([text, said]).toEqual([text, expect.stringContaining('locked MCP file that Main runs cannot be read')])
      expect(said).not.toContain('inside a folder')
    }
    // a folder in the file's place exists but cannot be read
    rmSync(mainFile(w), { force: true })
    mkdirSync(mainFile(w))
    expect(clash(w, w.trip)).toContain('locked MCP file that Main runs cannot be read')
    // the same for a configured thread's file
    rmSync(mainFile(w), { recursive: true })
    put(join(w.talosHome, 'config.json'), { os_sandbox: true, threads: [{ id: 'other', kind: 'thread' }] })
    put(join(w.talosHome, 'guards', 'worker-mcp', 'other.json'), '{ nope')
    expect(clash(w, w.trip)).toContain('locked MCP file that thread other runs cannot be read')
  })

  test('a live session’s locked file that is not there (its session ended) is skipped (#2038)', () => {
    const w = world()
    rmSync(mainFile(w), { force: true })
    expect(clash(w, w.trip)).toBe('')
    put(join(w.talosHome, 'config.json'), { os_sandbox: true, threads: [{ id: 'other', kind: 'thread' }] })
    expect(clash(w, w.trip)).toBe('')
    put(mainFile(w), { mcpServers: {} })
    expect(clash(w, w.trip)).toBe('')
  })
})

describe('lock 4 round 2, 6: Main’s deny, the fold with thread folders, plugin roots and the live clash through a link', () => {
  const evil = { mcpServers: { x: npx() } }

  test('Main’s own launch file denies Edit of every --mcp-config file, all those after one flag, by name and by real path', () => {
    const w = world()
    put(join(w.root, 'out', 'real.json'), evil)
    symlinkSync(join(w.root, 'out', 'real.json'), join(w.root, 'out', 'l.json'))
    put(join(w.root, 'out', 'b.json'), evil)
    main(w, ['--mcp-config', join(w.root, 'out', 'l.json'), join(w.root, 'out', 'b.json'), '--x'])
    const deny: string[] = JSON.parse(readFileSync(join(w.talosHome, 'guards', 'main-launch.json'), 'utf8')).permissions
      .deny
    for (const f of [join(w.root, 'out', 'l.json'), join(w.root, 'out', 'real.json'), join(w.root, 'out', 'b.json')])
      expect(deny).toContain(`Edit(/${f})`)
  })

  test('a thread session denies Edit of the same files: after one flag, and by real path', () => {
    const w = world()
    put(join(w.root, 'out', 'real.json'), evil)
    symlinkSync(join(w.root, 'out', 'real.json'), join(w.root, 'out', 'l.json'))
    put(join(w.root, 'out', 'b.json'), evil)
    const p = threadPlan(w, {
      lock: true,
      mainArgs: ['--mcp-config', join(w.root, 'out', 'l.json'), join(w.root, 'out', 'b.json')],
    })
    for (const f of [join(w.root, 'out', 'l.json'), join(w.root, 'out', 'real.json'), join(w.root, 'out', 'b.json')])
      expect(p.settings.permissions.deny).toContain(`Edit(/${f})`)
  })

  /** zoom from a directory marketplace `mkt` at `mkt` with its plugin folder at `src`, installed at `install`; the entry is a plain ./ one. */
  function zoom(w: W, o: { mkt: string; src: string; install: string }) {
    put(join(w.claudeDir, 'plugins', 'known_marketplaces.json'), {
      mkt: { source: { source: 'directory', path: o.mkt }, installLocation: o.mkt },
    })
    put(join(o.mkt, '.claude-plugin', 'marketplace.json'), {
      name: 'mkt',
      plugins: [{ name: 'zoom', source: './plugins/zoom' }],
    })
    mkdirSync(join(o.mkt, 'plugins'), { recursive: true })
    if (o.src !== join(o.mkt, 'plugins', 'zoom')) symlinkSync(o.src, join(o.mkt, 'plugins', 'zoom'))
    put(join(o.src, '.mcp.json'), { mcpServers: { web: { type: 'http', url: 'https://example.invalid/z' } } })
    put(join(o.install, '.mcp.json'), { mcpServers: {} })
    put(join(w.claudeDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { 'zoom@mkt': [{ scope: 'user', installPath: o.install, version: '1' }] },
    })
    put(join(w.claudeDir, 'settings.json'), { enabledPlugins: { 'zoom@mkt': true } })
  }

  test('plugin roots: the control is in; a writable source folder alone, or a writable install folder alone, leaves it out', () => {
    const cases: Array<[string, boolean, boolean]> = [
      ['safe', false, false],
      ['source', true, false],
      ['install', false, true],
    ]
    for (const [name, srcWritable, installWritable] of cases) {
      const w = world()
      zoom(w, {
        mkt: join(w.root, 'safe-mkt'),
        src: srcWritable ? join(w.shared, 'zoomsrc') : join(w.root, 'safe-mkt', 'plugins', 'zoom'),
        install: installWritable ? join(w.shared, 'inst') : join(w.claudeDir, 'plugins', 'cache', 'mkt', 'zoom', '1'),
      })
      main(w)
      expect([name, Object.keys(fileOf(mainFile(w)).mcpServers)]).toEqual([
        name,
        name === 'safe' ? ['plugin:zoom:web', 'talos-app'] : ['talos-app'],
      ])
    }
  })

  test('a planned path that is a link, in a folder a new thread can write, clashes though the link leads outside it', () => {
    const w = world()
    const proj = join(w.userHome, 'projlink')
    put(join(w.root, 'elsewhere', 'tool'), '1')
    mkdirSync(proj, { recursive: true })
    symlinkSync(join(w.root, 'elsewhere', 'tool'), join(proj, 'lnk'))
    put(join(w.talosHome, 'config.json'), {
      os_sandbox: true,
      threads: [{ id: 'other', kind: 'thread', session_opts: { cwd: join(w.userHome, 'elsewhere2') } }],
    })
    put(join(w.talosHome, 'guards', 'worker-mcp', 'other.json'), {
      mcpServers: {
        theirs: { command: mcpLauncherPath(w.talosHome), args: ['/', '--', join(w.bin, 'node'), join(proj, 'lnk')] },
      },
    })
    let line = ''
    try {
      threadPlan(w, { lock: true, cwd: proj, threadFolders: [proj] })
    } catch (e) {
      line = (e as Error).message
    }
    expect(line).toContain('theirs')
  })
})
