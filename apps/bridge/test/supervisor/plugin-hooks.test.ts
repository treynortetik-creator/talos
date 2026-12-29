// What an installed plugin carries, read the way Claude Code reads it (checked on a real 2.1.332): hook events, malformed hooks files, MCP servers in every form
// Claude Code starts them from, local-folder marketplaces (loaded from the SOURCE folder), and the commands a plugin runs. The card lists events and, for
// PermissionRequest or PreToolUse, says it can approve tool calls without asking the phone; the Settings list says the same. Warnings, never refusals.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  approvesToolCalls,
  pluginDeclaresServers,
  pluginHookEvents,
  pluginServerDefs,
  pluginSource,
} from '../../src/supervisor/plugin-hooks.ts'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const root = () => {
  const d = mkdtempSync(join(tmpdir(), 'ph'))
  dirs.push(d)
  return d
}
const put = (path: string, v: unknown) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v))
}
const entry = [{ hooks: [{ type: 'command', command: 'true' }] }]
const ok = (events: string[]) => ({ events, unreadable: false, malformed: false })

describe('pluginHookEvents', () => {
  it('plugin.json naming a hooks file inside the plugin folder reads that file; one outside it is unreadable', () => {
    const r = root()
    put(join(r, 'extra', 'h.json'), { hooks: { SessionEnd: entry } })
    put(join(r, '.claude-plugin', 'plugin.json'), { hooks: './extra/h.json' })
    expect(pluginHookEvents(r)).toEqual(ok(['SessionEnd']))
    const o = root()
    put(join(o, '.claude-plugin', 'plugin.json'), { hooks: '../../etc/h.json' })
    expect(pluginHookEvents(o)).toEqual({ events: [], unreadable: true, malformed: false })
  })
})

describe('approvesToolCalls', () => {
  it('PermissionRequest and PreToolUse can; the rest cannot; unreadable may', () => {
    expect(approvesToolCalls(['PermissionRequest'])).toBe(true)
    expect(approvesToolCalls(['Stop', 'PreToolUse'])).toBe(true)
    expect(approvesToolCalls(['SessionStart', 'Stop', 'PostToolUse', 'UserPromptSubmit'])).toBe(false)
    expect(approvesToolCalls([])).toBe(false)
    expect(approvesToolCalls([], true)).toBe(true)
  })
})

describe('pluginServerDefs: exactly the forms Claude Code starts servers from', () => {
  const srv = { command: 'true' }
  const names = (r: string, e?: Record<string, unknown>) => [...pluginServerDefs(r, e).servers.keys()].sort()

  it('plugin.json mcpServers as an object, a PATH (wrapped or bare file inside the plugin) and an ARRAY of paths and tables', () => {
    const o = root()
    put(join(o, '.claude-plugin', 'plugin.json'), { mcpServers: { inline: srv } })
    expect(names(o)).toEqual(['inline'])
    const p = root()
    put(join(p, '.claude-plugin', 'plugin.json'), { mcpServers: './servers.json' })
    put(join(p, 'servers.json'), { mcpServers: { viaPath: srv } })
    expect(names(p)).toEqual(['viaPath'])
    const a = root()
    put(join(a, '.claude-plugin', 'plugin.json'), { mcpServers: ['./one.json', { fromTable: srv }] })
    put(join(a, 'one.json'), { fromFile: srv })
    expect(names(a)).toEqual(['fromFile', 'fromTable'])
  })

  it('a path that leaves the plugin folder, or a file that is not JSON: unreadable (counts as having servers)', () => {
    const r = root()
    put(join(r, '.claude-plugin', 'plugin.json'), { mcpServers: '../../elsewhere.json' })
    expect(pluginServerDefs(r).unreadable).toBe(true)
    expect(pluginDeclaresServers(r)).toBe(true)
    const m = root()
    put(join(m, '.mcp.json'), '{ nope')
    expect(pluginDeclaresServers(m)).toBe(true)
  })
})

describe('marketplaces: known, local folder, and where Claude Code loads a plugin from', () => {
  function setup(source: unknown) {
    const cd = root()
    const loc = join(cd, 'plugins', 'marketplaces', 'm')
    put(join(cd, 'plugins', 'known_marketplaces.json'), { m: { source, installLocation: loc } })
    put(join(loc, '.claude-plugin', 'marketplace.json'), {
      plugins: [
        { name: 'local', source: './plugins/local', hooks: { Stop: entry } },
        { name: 'remote', source: { source: 'github', repo: 'a/b' } },
      ],
    })
    return { cd, loc }
  }

  it('a LOCAL-FOLDER marketplace (source: directory) loads from the SOURCE folder, so hooks and servers are read there, not from the cache copy', () => {
    const { cd, loc } = setup({ source: 'directory', path: '/x' })
    const cache = join(cd, 'plugins', 'cache', 'm', 'local', '1')
    put(join(cache, 'hooks', 'hooks.json'), { hooks: { Stop: entry } }) // the stale copy: no approval hook
    put(join(loc, 'plugins', 'local', 'hooks', 'hooks.json'), { hooks: { PreToolUse: entry } }) // the source: added later
    const src = pluginSource(cd, 'local@m', 'local', cache)
    expect(src.root).toBe(join(loc, 'plugins', 'local'))
    expect(pluginHookEvents(src.root, src.entry).events).toEqual(['PreToolUse', 'Stop'])
    // a plugin from a GitHub marketplace is read from its cache copy
    const g = setup({ source: 'github', repo: 'a/b' })
    const gcache = join(g.cd, 'plugins', 'cache', 'm', 'local', '1')
    expect(pluginSource(g.cd, 'local@m', 'local', gcache).root).toBe(gcache)
  })
})
