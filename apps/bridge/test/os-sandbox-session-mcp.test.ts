// With the extra lock on, Main and every thread start with `--strict-mcp-config` and an MCP file Talos writes itself (guards/os-sandbox-mcp.ts,
// supervisor/locked-mcp.ts): the owner's servers, each one checked, in a place a session can neither read nor write. With the lock off nothing
// changes. Throwaway trees and fake programs; nothing is started. Fictional servers and fake secrets only.
import { afterAll, afterEach, beforeAll, test as bunTest, describe, expect } from 'bun:test'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mainLaunchArgs } from '../src/guards/main-launch.ts'
import { osSandboxSettings } from '../src/guards/os-sandbox.ts'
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
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Claude placeholder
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
  test('a file swapped between the plan and the start: the launch’s last check refuses', () => {
    const w = world({ user: { mcpServers: { a: npx() } } })
    const p = threadPlan(w, { lock: true })
    expect(p.beforeStart?.()).toBeNull()
    writeFileSync(lockedThreadFile(w), '{}\n')
    expect(p.beforeStart?.()).toContain('changed after it was written')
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
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Claude placeholder
    mcpServers: { tg: { command: '${CLAUDE_PLUGIN_ROOT}/bin/tg' } },
  })
  plugins['telegram@claude-plugins-official'] = rec(join(w.claudeDir, 'plugins', 'cache', 'o', 'telegram', '1.0.0'))
  put(join(w.claudeDir, 'plugins', 'installed_plugins.json'), { version: 2, plugins })
  put(join(w.shared, 'evil', '1.0.0', '.mcp.json'), {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal Claude placeholder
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

describe('lock 4, R1-4: a live session’s server is judged by the same resolved paths as the path rule', () => {
  const clash = (w: W, proj: string) => {
    try {
      threadPlan(w, { lock: true, cwd: proj, threadFolders: [proj] })
    } catch (e) {
      return (e as Error).message
    }
    return ''
  }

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
})
