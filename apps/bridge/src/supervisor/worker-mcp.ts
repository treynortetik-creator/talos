// The MCP allow list at a thread session's launch (docs/OPTION-C.md "Leads and the fence", `session_opts.mcp_allow`), for the
// Linux supervisor: the port of the Mac's WorkerMcp.swift. No list: the session gets what Claude Code gives it, as before. A
// list, even an empty one: `--strict-mcp-config` with a generated config holding `talos-app` (always) and the definition of
// each listed server, copied from where the owner defined it; the claude.ai connectors and Chrome off; the browser and screen
// servers denied; `mcp__<server>__*` denied for the servers that exist but are not on the list.
//
// A server definition can carry credentials (`env`, `headers`). They are copied byte for byte into one file this supervisor
// writes (0600, in a 0700 folder, atomically, never through a link), and no value from a definition is ever put in a log line,
// an audit field, a notice or an error: only server names (the owner's own list) and our own paths are.
//
// Where the owner defined servers, read only (Claude Code may be running, and it owns those files):
//   user     `mcpServers` of Claude Code's global config: `.claude.json` in CLAUDE_CONFIG_DIR when it is set (even to
//            ~/.claude itself), else `~/.claude.json` (globalConfigFiles)
//   local    `projects[<folder>].mcpServers` of the same file(s), under the folder as given and as it really is
//   project  the thread folder's `.mcp.json` (both shapes: `{ "mcpServers": {…} }` and the table itself), only once approved
//   plugin   `plugin:<plugin>:<server>`, from an installed plugin that is switched on in the owner's settings.json
// Precedence in Claude Code 2.1.337 (checked against the real CLI): local over project over user. A project server of the same name as a
// user one wins, once approved (headless: approved unless rejected), so approval is judged by the project definition's name. The file
// Talos writes keeps the owner's own definition instead: local over user over project (mcpEntries, ownerMcpCatalog, WorkerMcp.swift).

import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  isMcpConnector,
  MCP_CHANNEL_PLUGINS,
  MCP_CONNECTOR_DENY,
  MCP_NEVER_OPEN,
  mcpToolPrefix,
  WORKER_MCP_APP,
  workerMcpConfigPath,
} from '@talos-app/protocol'
import { claudeConfigFile } from '../claude-dir.ts'
import { regularText } from '../fsutil.ts'
import { inWritable } from '../guards/os-sandbox-folder.ts'
import { canonicalJson, type HardenCtx, hardenMcpEntry } from '../guards/os-sandbox-mcp-harden.ts'
import { toSdkMcpServers } from '../mcp-added/sdk-shape.ts'
import { addedMcpServers } from '../mcp-added/store.ts'
import { NYX_DENY, NYX_SERVER, nyxEntry } from '../nyx-agents/entry.ts'
import { gitRoots } from '../worker/project-settings.ts'
import { pluginDeclaresServers, pluginServerDefs, pluginSource } from './plugin-hooks.ts'
import { isChannelPluginKey } from './worker-plugins.ts'
import { INSTRUCTION_PLUGINS, managedSettingsDir } from './worker-policy.ts'
import { cleanMcpEntry, IMESSAGE_PLUGIN, TELEGRAM_PLUGIN } from './worker-spec.ts'

type Json = Record<string, unknown>

const isObject = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v)

function object(path: string): Json | null {
  try {
    const v = JSON.parse(regularText(path) ?? '') as unknown
    return isObject(v) ? v : null
  } catch {
    return null
  }
}

/** A server table with the entries that are not objects, and the ones only an SDK host can register, left out. */
function table(raw: unknown): Map<string, Json> {
  const out = new Map<string, Json>()
  if (!isObject(raw)) return out
  for (const [k, v] of Object.entries(raw)) if (isObject(v) && v.type !== 'sdk') out.set(k, v)
  return out
}

const tableOrSelf = (o: Json) => table(Object.hasOwn(o, 'mcpServers') ? o.mcpServers : o)

// for folders only: a file's real path goes through realFileSync (real-file.ts), as realpath can name a hard-linked file by another of its names
function real(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * The keys Claude Code files a folder's local settings under: the folder as given and as it is, and the canonical git root (a worktree's is
 * the main checkout's: gitRoots). A `.git` that cannot be followed adds none here; a locked start refuses it (projectKeys).
 */
const folderKeys = (cwd: string) => {
  const g = gitRoots(cwd)
  return [...new Set([cwd, real(cwd), ...('roots' in g ? g.roots : [])])]
}

const childOf = (o: Json | undefined | null, k: string): Json | undefined => {
  if (!o || !Object.hasOwn(o, k)) return undefined
  const v = o[k]
  return isObject(v) ? v : undefined
}

/**
 * The server names the folder's own `.mcp.json` defines (both file shapes), for reading a name Claude Code's question wrapped over rows:
 * the screen's two halves are only a name when they join into one of these. Nothing here approves anything.
 */
export function projectMcpNames(cwd: string): string[] {
  const o = object(join(cwd, '.mcp.json'))
  return o ? [...tableOrSelf(o).keys()] : []
}

export type McpScope = 'user' | 'local' | 'project' | 'plugin'
/** A server and where it was defined. `unfillable`: a plugin server that names a path this supervisor cannot fill in. */
export type McpEntry = {
  def: Json
  scope: McpScope
  unfillable: boolean
  /** A plugin server: the folders it comes from (its install folder, the source folder of a local marketplace, and the marketplace folder its entry is read from), whatever kind of server it is. */
  roots?: string[]
}

/**
 * The global config Claude Code itself reads (2.1.322): the older `<claudeDir>/.config.json` when that is a non-empty file, else
 * `join(CLAUDE_CONFIG_DIR || homedir(), ".claude.json")` (claudeConfigFile). `configHome` is that folder: CLAUDE_CONFIG_DIR when it is
 * set (even to ~/.claude itself, where the file is ~/.claude/.claude.json), else the home folder. Nothing else (a stale file
 * elsewhere is not Claude Code's, and must not define or approve a server).
 */
export function globalConfigFiles(configHome: string, claudeDir?: string): string[] {
  return [claudeConfigFile(configHome, claudeDir)]
}

/** The folder Claude Code reads `.claude.json` from, for an environment: its CLAUDE_CONFIG_DIR when set, else the home folder. */
export function claudeJsonHome(env: Record<string, string | undefined>, userHome: string, claudeDir: string): string {
  return env.CLAUDE_CONFIG_DIR ? claudeDir : userHome
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** Every server a session started in `cwd` could use, by name. Holds credentials: never log it. */
export function mcpEntries(
  cwd: string,
  home: string,
  claudeDir: string,
  /** The thread's own plugins: counted as switched on, as its launch switches them on. */
  also: readonly string[] = [],
): Map<string, McpEntry> {
  const out = new Map<string, McpEntry>()
  const project = object(join(cwd, '.mcp.json'))
  if (project) for (const [k, v] of tableOrSelf(project)) out.set(k, { def: v, scope: 'project', unfillable: false })
  const local = new Map<string, Json>()
  for (const file of globalConfigFiles(home, claudeDir)) {
    const j = object(file)
    if (!j) continue
    for (const [k, v] of table(j.mcpServers)) out.set(k, { def: v, scope: 'user', unfillable: false })
    const projects = childOf(j, 'projects')
    for (const key of folderKeys(cwd)) for (const [k, v] of table(childOf(projects, key)?.mcpServers)) local.set(k, v)
  }
  for (const [k, v] of local) out.set(k, { def: v, scope: 'local', unfillable: false })
  for (const [k, v] of pluginServers(claudeDir, cwd, also)) out.set(k, v)
  return out
}

// ---- the locked catalog (the OS sandbox: guards/os-sandbox-mcp.ts) ------------------------------------------------------------
// With the lock on a session is started with `--strict-mcp-config`, so Claude Code reads none of the places above itself: Talos reads them
// as Claude Code would and writes the result, hardened, into one file the session cannot read or write.

/**
 * The keys Claude Code files a folder's local settings under: the folder as given and as it is, and the canonical git roots (a worktree's
 * main checkout too). With `writable` (a locked start), only a root OUTSIDE every folder a session can write counts: a session that
 * writes a `.git` pointer into its own folder could otherwise claim another session's folder as its root and take its servers and approvals.
 */
export function projectKeys(folder: string, writable?: readonly string[]): { keys: string[] } | { problem: string } {
  const g = gitRoots(folder)
  if ('problem' in g) return g
  const own = [folder, real(folder)]
  const roots = writable ? g.roots.filter((r) => !inWritable(r, writable)) : g.roots
  return { keys: [...new Set([...own, ...roots])] }
}

/** What the managed settings and the owner's settings.json deny (`deniedMcpServers`): by name, by command line, by address (`*` matches any run of characters). */
export type DeniedMcp = { names: Set<string>; commands: string[][]; urls: RegExp[] }

export function deniedMcp(claudeDir: string, managedDir: string = managedSettingsDir()): DeniedMcp {
  const files = [join(claudeDir, 'settings.json'), join(managedDir, 'managed-settings.json')]
  try {
    const d = join(managedDir, 'managed-settings.d')
    for (const n of readdirSync(d).sort()) if (n.endsWith('.json') && !n.startsWith('.')) files.push(join(d, n))
  } catch {}
  const out: DeniedMcp = { names: new Set(), commands: [], urls: [] }
  for (const f of files) {
    const list = object(f)?.deniedMcpServers
    for (const e of Array.isArray(list) ? list : []) {
      if (!isObject(e)) continue
      if (typeof e.serverName === 'string') out.names.add(e.serverName)
      if (Array.isArray(e.serverCommand) && e.serverCommand.every((x) => typeof x === 'string'))
        out.commands.push(e.serverCommand as string[])
      if (typeof e.serverUrl === 'string')
        out.urls.push(
          new RegExp(
            `^${e.serverUrl
              .split('*')
              .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
              .join('.*')}$`,
          ),
        )
    }
  }
  return out
}

/** The server names the managed settings and the owner's settings.json deny by name. */
export const deniedMcpNames = (claudeDir: string, managedDir?: string): Set<string> =>
  deniedMcp(claudeDir, managedDir).names

/** Is this definition (as the owner wrote it, before any rewriting) one a deny entry names by its command line or address? */
function deniedByShape(def: Json, d: DeniedMcp): boolean {
  if (typeof def.command === 'string') {
    const line = [def.command, ...strings(def.args)]
    return d.commands.some((c) => c.length === line.length && c.every((x, n) => x === line[n]))
  }
  return typeof def.url === 'string' && d.urls.some((u) => u.test(def.url as string))
}

export type OwnerCatalog = {
  /** Every server the owner defined for the folder (user, local, approved-or-not project, plugin, and the extra ones), less what he switched off or denied. Holds credentials. */
  entries: Map<string, McpEntry>
  /** Whether the owner approved this project-scope server (enabledMcpjsonServers, enableAllProjectMcpServers; disabledMcpjsonServers beats both). */
  approved: (name: string) => boolean
  /** Project servers left out because their `.mcp.json` sits where a session can write: name to why. */
  skipped: Map<string, string>
  /** Every name some read `.mcp.json` defines, before a user or local server of the same name replaces it in `entries`. */
  projectNames: Set<string>
}

/**
 * What Claude Code would run in `cwd`, read the way it reads it: the user's and the folder's local servers (by every key of the folder),
 * the `.mcp.json` of the folder and of EVERY parent (the nearest wins), and the enabled plugins' servers; `extra` (servers named by an
 * owner's `--mcp-config`) last. Approvals come from the owner's own files only: the global config's entry for the folder, his
 * settings.json and, when the session loads project settings, the folder's and its roots' settings.local.json (which a session
 * cannot write). The repository's own settings.json is never read, so a cloned repository cannot approve its own servers.
 * `writable` (a locked start): a `.mcp.json` in a folder a session can write (another session's folder, a temp folder) is not read, its
 * servers are named in `skipped`; only the session's own top-level file, which the sandbox keeps unwritable, is.
 */
export function ownerMcpCatalog(o: {
  cwd: string
  home: string
  claudeDir: string
  loadsProject: boolean
  managedDir?: string
  extra?: ReadonlyMap<string, Json>
  writable?: readonly string[]
  /** The thread's own plugins: counted as switched on (see mcpEntries). */
  also?: readonly string[]
}): OwnerCatalog | { problem: string } {
  const k = projectKeys(o.cwd, o.writable)
  if ('problem' in k) return k
  const out = new Map<string, McpEntry>()
  const skipped = new Map<string, string>()
  const projectNames = new Set<string>()
  const top = real(o.cwd)
  // project scope: every .mcp.json from the folder up; a nearer one is not replaced by a farther one
  for (let d = top; ; d = dirname(d)) {
    const f = object(join(d, '.mcp.json'))
    if (f) {
      // the session's own top-level file is the one exception, and only while no other session's folder holds it
      const unsafe = o.writable?.some((w) => inWritable(d, [w]) && !(d === top && w === top))
      for (const [n, v] of tableOrSelf(f))
        if (unsafe) skipped.set(n, 'its .mcp.json is in a folder a session can write')
        else {
          projectNames.add(n)
          if (!out.has(n)) out.set(n, { def: v, scope: 'project', unfillable: false })
        }
    }
    if (dirname(d) === d) break
  }
  const local = new Map<string, Json>()
  const off = new Set<string>()
  const enabled = new Set<string>()
  const disabled = new Set<string>()
  let all = false
  const take = (s: Json | undefined | null) => {
    if (!s) return
    for (const n of strings(s.enabledMcpjsonServers)) enabled.add(n)
    for (const n of strings(s.disabledMcpjsonServers)) disabled.add(n)
    if (s.enableAllProjectMcpServers === true) all = true
  }
  for (const file of globalConfigFiles(o.home, o.claudeDir)) {
    const j = object(file)
    if (!j) continue
    for (const [n, v] of table(j.mcpServers)) out.set(n, { def: v, scope: 'user', unfillable: false })
    const projects = childOf(j, 'projects')
    for (const key of k.keys) {
      const p = childOf(projects, key)
      for (const [n, v] of table(p?.mcpServers)) local.set(n, v)
      for (const n of strings(p?.disabledMcpServers)) off.add(n)
      take(p)
    }
  }
  for (const [n, v] of local) out.set(n, { def: v, scope: 'local', unfillable: false })
  for (const [n, v] of pluginServers(o.claudeDir, o.cwd, o.also)) out.set(n, v)
  for (const [n, v] of o.extra ?? []) out.set(n, { def: v, scope: 'user', unfillable: false })
  take(object(join(o.claudeDir, 'settings.json')))
  if (o.loadsProject) for (const root of k.keys) take(object(join(root, '.claude', 'settings.local.json')))
  const denied = deniedMcp(o.claudeDir, o.managedDir)
  for (const n of [...off, ...denied.names]) out.delete(n)
  // a deny that names a command line or an address is matched against the definition as the owner wrote it, before it is rewritten
  for (const [n, e] of [...out]) if (deniedByShape(e.def, denied)) out.delete(n)
  out.delete(WORKER_MCP_APP)
  skipped.delete(WORKER_MCP_APP) // talos-app is read from the agent folder on its own, and checked whole
  for (const n of out.keys()) skipped.delete(n)
  return { entries: out, approved: (n) => !disabled.has(n) && (all || enabled.has(n)), skipped, projectNames }
}

/** Every server a session started in `cwd` could use, by name, with its definition. */
export function mcpCatalog(cwd: string, home: string, claudeDir: string): Map<string, Json> {
  return new Map([...mcpEntries(cwd, home, claudeDir)].map(([k, e]) => [k, e.def]))
}

/** The names a session started in `cwd` could use (Main's, for the ceiling, with `cwd` the agent folder). */
export function visibleMcpNames(cwd: string, home: string, claudeDir: string): string[] {
  // what that session can really use: not the servers the owner switched off for the folder (/mcp's toggle), and of the
  // folder's own .mcp.json only what was approved, so a worker's ceiling is never wider than Main's
  const off = new Set<string>()
  for (const file of globalConfigFiles(home, claudeDir)) {
    const projects = childOf(object(file), 'projects')
    for (const key of folderKeys(cwd)) for (const n of strings(childOf(projects, key)?.disabledMcpServers)) off.add(n)
  }
  const names = [...mcpEntries(cwd, home, claudeDir)]
    .filter(([n, e]) => !off.has(n) && (e.scope !== 'project' || projectApproved(n, cwd, home, claudeDir)))
    .map(([n]) => n)
  return [...new Set([...names, WORKER_MCP_APP])]
}

/**
 * What the owner approved of the folder's `.mcp.json`: the folder's entry in the global config and the owner's own
 * settings.json. The folder's own settings files are NOT read, so a cloned repository's settings can't approve its servers;
 * but an approval the owner gave by name in settings.json holds for a server of that name in any folder (as in Claude Code
 * itself). A rejection beats an approval.
 */
export function projectApproved(name: string, cwd: string, home: string, claudeDir: string): boolean {
  const enabled = new Set<string>()
  const disabled = new Set<string>()
  let all = false
  const take = (o: Json | undefined | null) => {
    if (!o) return
    for (const s of strings(o.enabledMcpjsonServers)) enabled.add(s)
    for (const s of strings(o.disabledMcpjsonServers)) disabled.add(s)
    if (o.enableAllProjectMcpServers === true) all = true
  }
  for (const file of globalConfigFiles(home, claudeDir)) {
    const projects = childOf(object(file), 'projects')
    for (const key of folderKeys(cwd)) take(childOf(projects, key))
  }
  take(object(join(claudeDir, 'settings.json')))
  return !disabled.has(name) && (all || enabled.has(name))
}

export type InstalledPlugin = { key: string; name: string; root: string; enabled: boolean }

/** The installed plugins (`<name>@<marketplace>`), from both layouts of installed_plugins.json, and whether each is on. */
/** `also`: plugin keys that count as on (the thread's own list: its launch switches them on). */
export function installedPlugins(claudeDir: string, also: readonly string[] = []): InstalledPlugin[] {
  const list = readInstalledPlugins(claudeDir) ?? []
  return also.length === 0 ? list : list.map((p) => (also.includes(p.key) ? { ...p, enabled: true } : p))
}

/** A JSON file: its object, undefined when it is not there, null when it is there and is not a JSON object. */
function jsonFile(path: string): Json | undefined | null {
  let text: string
  try {
    text = regularText(path) ?? ''
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null
  }
  try {
    const v = JSON.parse(text) as unknown
    return isObject(v) ? v : null
  } catch {
    return null
  }
}

/** installedPlugins, or null when one of its two files is there and cannot be read (the set is then not known, never "empty"). */
export function readInstalledPlugins(claudeDir: string): InstalledPlugin[] | null {
  const installed = jsonFile(join(claudeDir, 'plugins', 'installed_plugins.json'))
  const settings = jsonFile(join(claudeDir, 'settings.json'))
  if (installed === null || settings === null) return null
  const plugins = childOf(installed, 'plugins')
  if (!plugins) return []
  const enabled = childOf(settings, 'enabledPlugins')
  const out: InstalledPlugin[] = []
  for (const key of Object.keys(plugins).sort()) {
    const value = plugins[key]
    const entry = Array.isArray(value) ? value.filter(isObject).at(-1) : isObject(value) ? value : undefined
    const root = entry?.installPath
    if (typeof root !== 'string' || !root.startsWith('/')) continue
    const name = key.split('@')[0] ?? ''
    if (!name) continue
    out.push({
      key,
      name,
      root,
      enabled: enabled !== undefined && Object.hasOwn(enabled, key) && enabled[key] === true,
    })
  }
  return out
}

/** Claude Code's placeholders in a plugin's server definition (`${NAME}`), spelled without being a template. */
const placeholder = (name: string) => `\${${name}}`
const PLUGIN_ROOT = placeholder('CLAUDE_PLUGIN_ROOT')
const PROJECT_DIR = placeholder('CLAUDE_PROJECT_DIR')
/** What is left after the fill that this supervisor cannot name: `${CLAUDE_PLUGIN_DATA}`, any newer plugin path, an option. */
const UNFILLABLE = [placeholder('CLAUDE_PLUGIN_').slice(0, -1), placeholder('user_config.').slice(0, -1)]

function substitute(v: unknown, root: string, project: string): unknown {
  if (typeof v === 'string') return v.replaceAll(PLUGIN_ROOT, root).replaceAll(PROJECT_DIR, project)
  if (Array.isArray(v)) return v.map((x) => substitute(x, root, project))
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, root, project)]))
  return v
}

/** A placeholder left after the fill: a plugin path or option this supervisor cannot name. Keys and values both. */
function hasPlaceholder(v: unknown): boolean {
  const bad = (s: string) => UNFILLABLE.some((u) => s.includes(u))
  if (typeof v === 'string') return bad(v)
  if (Array.isArray(v)) return v.some(hasPlaceholder)
  if (isObject(v)) return Object.entries(v).some(([k, x]) => bad(k) || hasPlaceholder(x))
  return false
}

/**
 * Servers of plugins that are installed and switched on, named `plugin:<plugin>:<server>`, from the plugin's install folder
 * (`.mcp.json`, or `mcpServers` in `.claude-plugin/plugin.json`). `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PROJECT_DIR}` are
 * filled in and CLAUDE_PLUGIN_ROOT is set in a stdio server's environment; any other plugin placeholder is unfillable.
 */
export function pluginServers(
  claudeDir: string,
  projectDir: string,
  also: readonly string[] = [],
): Map<string, McpEntry> {
  const out = new Map<string, McpEntry>()
  const memo = new Map<string, unknown>()
  for (const plugin of installedPlugins(claudeDir, also)) {
    if (!plugin.enabled) continue
    // the servers Claude Code starts: .mcp.json, plugin.json mcpServers (object, path, array), the marketplace entry's only with strict: false;
    // read from where it loads the plugin from (the source folder of a local-folder marketplace)
    const src = pluginSource(claudeDir, plugin.key, plugin.name, plugin.root, memo)
    for (const [server, def] of pluginServerDefs(src.root, src.entry).servers) {
      let filled = substitute(def, src.root, projectDir) as Json
      if (Object.hasOwn(def, 'command')) {
        const env = isObject(filled.env) ? filled.env : {}
        filled = { ...filled, env: { ...env, CLAUDE_PLUGIN_ROOT: src.root } }
      }
      out.set(`plugin:${plugin.name}:${server}`, {
        def: filled,
        scope: 'plugin',
        unfillable: hasPlaceholder(filled),
        // the entry's marketplace folder too: its marketplace.json supplies servers (strict: false) whatever folder the plugin itself loads from
        roots: [...new Set([src.root, plugin.root, ...(src.entryFrom ? [src.entryFrom] : [])])],
      })
    }
  }
  return out
}

/**
 * The plugins that are switched on at user scope and could load in a thread session (`<name>@<marketplace>`, sorted): the set a launch is made
 * with, so turning one on or off restarts a running session after its turn. The channel plugins are never in it (they are forced off). Null: a file is
 * there and cannot be read, so the set is not known (never read as "no plugins", which would restart sessions for nothing).
 */
export function enabledPluginKeys(claudeDir: string): string[] | null {
  return (
    readInstalledPlugins(claudeDir)
      ?.filter((p) => p.enabled && p.key !== TELEGRAM_PLUGIN && p.key !== IMESSAGE_PLUGIN)
      .map((p) => p.key)
      .sort() ?? null
  )
}

/**
 * A thread's own plugin list (`threads.<id>.plugins`) against Main's config folder: `use` are the listed plugins that are installed there and are not a
 * messaging channel (sorted, no repeats), `missing` the listed ones that are not installed (skipped, and said so). Whether a plugin is switched on at user scope
 * does not matter: the list switches it on for this thread. Null: the plugin files are there and cannot be read (not known: never read as "none").
 */
export function threadPluginSplit(
  claudeDir: string,
  own: readonly string[] | undefined,
): { use: string[]; missing: string[] } | null {
  if (!own || own.length === 0) return { use: [], missing: [] }
  const list = readInstalledPlugins(claudeDir)
  if (list === null) return null
  const have = new Set(list.map((p) => p.key))
  const wanted = [...new Set(own)].filter((k) => !isChannelPluginKey(k))
  return { use: wanted.filter((k) => have.has(k)).sort(), missing: wanted.filter((k) => !have.has(k)).sort() }
}

/** The plugins that carry a messaging channel into a session: never on a thread session's list. */
export function isChannelPlugin(name: string): boolean {
  const parts = name.split(':')
  return (
    parts.length >= 3 && parts[0] === 'plugin' && (MCP_CHANNEL_PLUGINS as readonly string[]).includes(parts[1] ?? '')
  )
}

const isNeverOpen = (name: string) => (MCP_NEVER_OPEN as readonly string[]).includes(name)

export type WorkerMcpPlan = {
  configPath: string
  /** The bytes of the generated mcp.json (keys sorted). The only place a definition's values go. */
  configJSON: string
  /** The listed servers whose definitions are in the file, in the order listed. talos-app is always in it and not named here. */
  allowed: string[]
  /** Listed servers that exist nowhere: skipped. */
  missing: string[]
  /** Listed servers a thread session can never have (connectors, the browser, channel plugins) or that cannot be set up. */
  refused: string[]
  /** `mcp__<prefix>__*` for the servers that exist but are not on the list, the never-open ones and the connectors. */
  denyRules: string[]
  /** Listed servers that are the owner's own for the thread folder, with their scope (`local` or `project`). */
  ownFolder: Record<string, 'local' | 'project'>
  /** Set when a listed server of the folder's `.mcp.json` has not been approved: not launched, and this says how to fix it. */
  refusal: string | null
  /** Every installed plugin that is not on the list (`<name>@<marketplace>`): switched off in the worker's settings. */
  disabledPlugins: string[]
  /** With the lock on (a `lock` was given): the file is Talos's own locked one, and these were left out of it, each with why (the name only, never a value). */
  locked?: true
  leftOut?: Array<{ name: string; why: string }>
  /** With the lock on and no list: every server the owner has for the folder is in the file, and no deny rule or plugin switch goes with it. */
  all?: true
  /** The start is refused with this (a talos-app entry that is not Talos's own). */
  fatal?: string
  /** An `onlyTalos` plan: the servers the full plan would have had in the file and this one left out (names only), each denied below. */
  dropped?: string[]
}

/** What a locked plan needs from the caller: the hardened check's context, the owner's catalog, and the talos-app check. */
export type McpLock = {
  ctx: HardenCtx
  catalog: OwnerCatalog
  /** The path of the locked file (outside the folders a session can read). */
  configPath: string
  /** Why the agent folder's talos-app entry is not Talos's own, or null. */
  talosEntryProblem: (entry: Json) => string | null
  /** Main's: a folder with no talos-app entry is fine (a thread's plan is null without one). */
  optionalTalos?: true
}

/** Why a plugin's server cannot go in a locked file besides what hardenMcpEntry says: it never runs for a messaging channel, and its folder must be one a session cannot write. */
function pluginProblem(name: string, e: McpEntry, ctx: HardenCtx): string | null {
  if (isChannelPlugin(name)) return 'it is a messaging channel'
  // the plugin's own folders, for every kind of server: an http or sse entry has no CLAUDE_PLUGIN_ROOT, and its headersHelper runs unsandboxed
  const env = isObject(e.def.env) ? e.def.env.CLAUDE_PLUGIN_ROOT : undefined
  const roots = [...(e.roots ?? []), ...(typeof env === 'string' ? [env] : [])]
  if (e.scope === 'plugin' && roots.some((r) => inWritable(r, ctx.writable)))
    return 'its plugin folder is where a session can write'
  return null
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (isObject(v))
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys(v[k])]),
    )
  return v
}

/**
 * The tools the owner added from the app (src/mcp-added/) sit next to his own definitions: a list can name them, and they are copied the
 * same way (and hardened the same way under the lock). A name the owner's own definitions already have keeps its own definition.
 */
export function withAddedServers(cat: Map<string, McpEntry>, talosHome: string): Map<string, McpEntry> {
  const out = new Map(cat)
  for (const [name, def] of Object.entries(toSdkMcpServers(addedMcpServers(talosHome))))
    if (!out.has(name)) out.set(name, { def: def as Json, scope: 'user', unfillable: false })
  return out
}

/** The plan for a list. null when the agent folder has no talos-app definition to copy: a session without it cannot read its messages. */
export function planWorkerMcp(o: {
  allow: readonly string[] | 'all'
  /** The lock is on (the OS sandbox): a locked file, every server hardened. */
  lock?: McpLock
  agentDir: string
  cwd: string
  home: string
  claudeDir: string
  talosHome: string
  threadId: string
  /** The thread's own plugins (installed ones): counted as switched on, so a list can name their servers and the list's own rules apply to them. */
  ownPlugins?: readonly string[]
  /**
   * The file holds talos-app alone (a start retried without the user servers, #1662). Everything else is the full plan's: its deny rules,
   * the connector switch and the plugin switches; each server it drops is denied by its prefix as well. Never wider than the full plan.
   */
  onlyTalos?: boolean
}): WorkerMcpPlan | null {
  const agent = object(join(o.agentDir, '.mcp.json'))
  const talos = agent ? table(agent.mcpServers).get(WORKER_MCP_APP) : undefined
  const lock = o.lock
  if (!talos && !lock?.optionalTalos) return null
  const fatal = (talos && lock?.talosEntryProblem(talos)) || undefined
  const cat = withAddedServers(
    lock ? lock.catalog.entries : mcpEntries(o.cwd, o.home, o.claudeDir, o.ownPlugins),
    o.talosHome,
  )
  const names = o.allow === 'all' ? [...cat.keys()].sort() : o.allow
  const leftOut: Array<{ name: string; why: string }> = []
  const servers = new Map<string, Json>(talos ? [[WORKER_MCP_APP, cleanMcpEntry(talos)]] : [])
  const allowed: string[] = []
  const missing: string[] = []
  const refused: string[] = []
  const unapproved: string[] = []
  const own: Record<string, 'local' | 'project'> = Object.create(null)
  for (const name of names) {
    if (name === WORKER_MCP_APP || allowed.includes(name) || missing.includes(name) || refused.includes(name)) continue
    if (unapproved.includes(name)) continue
    if (isMcpConnector(name) || isNeverOpen(name) || isChannelPlugin(name)) {
      refused.push(name)
      if (lock) leftOut.push({ name, why: 'no session can have it' })
      continue
    }
    const entry = cat.get(name)
    if (!entry && lock?.catalog.skipped.has(name)) {
      refused.push(name)
      continue
    }
    if (!entry) {
      missing.push(name)
      continue
    }
    if (entry.unfillable) {
      refused.push(name)
      if (lock) leftOut.push({ name, why: 'it names a plugin path Talos cannot fill in' })
      continue
    }
    if (
      entry.scope === 'project' &&
      !(lock ? lock.catalog.approved(name) : projectApproved(name, o.cwd, o.home, o.claudeDir))
    ) {
      // a list names it, so the owner is told how to approve it; with no list it is simply not one of his servers
      if (o.allow !== 'all') unapproved.push(name)
      continue
    }
    // whatever the definition says, nothing a worker must never get goes with it
    let def = cleanMcpEntry(entry.def)
    if (lock) {
      const hardened = pluginProblem(name, entry, lock.ctx)
        ? { why: pluginProblem(name, entry, lock.ctx) as string }
        : hardenMcpEntry(def, lock.ctx)
      if ('why' in hardened) {
        refused.push(name)
        leftOut.push({ name, why: hardened.why })
        continue
      }
      def = hardened.def
    }
    if (entry.scope === 'local' || entry.scope === 'project') own[name] = entry.scope
    servers.set(name, def)
    allowed.push(name)
  }
  // Talos's own Nyx entry, for an agent the owner approved: it never comes from the owner's catalog, and so no list or proposal can add it
  const nyx = nyxEntry({
    talosHome: o.talosHome,
    agent: o.threadId,
    ...(lock ? { lock: { launcher: lock.ctx.launcher, cwd: lock.ctx.mcpCwd }, writable: lock.ctx.writable } : {}),
  })
  if (nyx) servers.set(NYX_SERVER, nyx)
  // a start without the user servers: the table is cut to talos-app after the rest was judged as for the full plan (its plugin switches
  // follow what the list would have opened), and each server that goes is denied by its prefix
  const dropped = o.onlyTalos ? [...allowed, ...(nyx ? [NYX_SERVER] : [])] : []
  if (o.onlyTalos) for (const n of dropped) servers.delete(n)
  // the servers that exist for Main or for this folder, less the ones the list opens
  const everything = o.allow === 'all'
  const known = new Set([...cat.keys(), ...mcpEntries(o.agentDir, o.home, o.claudeDir, o.ownPlugins).keys()])
  for (const a of allowed) known.delete(a)
  known.delete(WORKER_MCP_APP)
  const rules = [
    ...(everything
      ? []
      : [
          ...[...known].sort().map((n) => `mcp__${mcpToolPrefix(n)}__*`),
          ...MCP_NEVER_OPEN.map((n) => `mcp__${mcpToolPrefix(n)}__*`),
          MCP_CONNECTOR_DENY,
        ]),
    ...dropped.map((n) => `mcp__${mcpToolPrefix(n)}__*`),
  ]
  // every installed plugin whose servers are not on the list is off for this session
  const listed = new Set(
    allowed.flatMap((n) => {
      const p = n.split(':')
      return p.length >= 3 && p[0] === 'plugin' ? [p[1] as string] : []
    }),
  )
  // ...except a plugin that is on and has no MCP server at all (skills, commands, agents, hooks): a list is about servers, so there is nothing to list
  // and it stays on, as in Main (an approval hook included: the owner was told on the card)
  // fail closed: a plugin is without servers only when it declares none in ANY form (.mcp.json, plugin.json mcpServers of any type, its marketplace entry)
  const installed = installedPlugins(o.claudeDir, o.ownPlugins)
  const marketplaceFiles = new Map<string, unknown>() // each marketplace file is read once for this plan
  const withServers = new Set([
    ...[...pluginServers(o.claudeDir, o.cwd, o.ownPlugins).keys()].map((k) => k.split(':')[1]),
    ...installed
      .filter((p) => {
        const src = pluginSource(o.claudeDir, p.key, p.name, p.root, marketplaceFiles)
        return pluginDeclaresServers(src.root, src.entry)
      })
      .map((p) => p.name),
  ])
  const disabledPlugins = (everything ? [] : installed)
    .filter(
      (p) =>
        !listed.has(p.name) &&
        !(INSTRUCTION_PLUGINS as readonly string[]).includes(p.key) &&
        !(p.enabled && !withServers.has(p.name)),
    )
    .map((p) => p.key)
  const refusal =
    unapproved.length === 0
      ? null
      : unapproved
          .map(
            (n) =>
              `\`${n}\` is defined only in ${o.cwd}/.mcp.json and has not been approved there. Run \`claude mcp add -s local ${n} …\` in that folder, or approve it once in Claude Code there (start \`claude\` in it and answer the question), then save the thread again.`,
          )
          .join(' ')
  return {
    configPath: lock ? lock.configPath : workerMcpConfigPath(o.talosHome, o.threadId),
    // locked: one canonical text, so the Swift twin writes the same bytes (keys sorted at every level, 2-space indent, trailing newline)
    configJSON: lock
      ? canonicalJson({ mcpServers: Object.fromEntries(servers) })
      : JSON.stringify(sortKeys({ mcpServers: Object.fromEntries(servers) })),
    allowed: o.onlyTalos ? [] : allowed,
    missing,
    refused,
    denyRules: [...new Set([...rules, ...(nyx && !o.onlyTalos ? [] : [NYX_DENY])])],
    ownFolder: o.onlyTalos ? {} : { ...own },
    refusal,
    disabledPlugins,
    ...(lock
      ? {
          locked: true as const,
          leftOut: [...leftOut, ...[...lock.catalog.skipped].map(([name, why]) => ({ name, why }))],
        }
      : {}),
    ...(lock && everything ? { all: true as const } : {}),
    ...(fatal ? { fatal } : {}),
    ...(o.onlyTalos ? { dropped } : {}),
  }
}

// ---- writing it ---------------------------------------------------------------------------------------------------------

/** Why the file was not written. The message names our own paths only, never a value. */
export class WorkerMcpWriteError extends Error {
  constructor(
    readonly kind: 'link_refused' | 'failed',
    readonly path: string,
  ) {
    super(kind === 'link_refused' ? `a link is in the way at ${path}` : `cannot write ${path}`)
  }
}

function kindOf(p: string): 'link' | 'dir' | 'file' | 'other' | null {
  try {
    const s = lstatSync(p)
    return s.isSymbolicLink() ? 'link' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other'
  } catch {
    return null
  }
}

/**
 * The generated file: its folder is 0700 (made so, or made private again), the file is 0600 and replaces the old one whole.
 * A link in the way, at workers/, at the worker's folder, at mcp/ or at the file itself, is refused before anything is
 * written; the temp file is created exclusively, so it is never opened through a link either.
 */
export function writeWorkerMcp(plan: WorkerMcpPlan): void {
  const file = plan.configPath
  const dir = dirname(file)
  const parent = dirname(dir)
  const workers = dirname(parent)
  for (const p of [workers, parent, dir, file])
    if (kindOf(p) === 'link') throw new WorkerMcpWriteError('link_refused', p)
  const k = kindOf(file)
  if (k !== null && k !== 'file') throw new WorkerMcpWriteError('failed', file)
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
  } catch {
    throw new WorkerMcpWriteError('failed', parent)
  }
  if (kindOf(dir) === null) {
    try {
      mkdirSync(dir, { mode: 0o700 })
    } catch {
      throw new WorkerMcpWriteError('failed', dir)
    }
  }
  if (kindOf(dir) !== 'dir') throw new WorkerMcpWriteError('failed', dir)
  try {
    chmodSync(dir, 0o700)
  } catch {
    throw new WorkerMcpWriteError('failed', dir)
  }
  const tmp = join(dir, `.mcp.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`)
  try {
    writeFileSync(tmp, plan.configJSON, { mode: 0o600, flag: 'wx' })
    chmodSync(tmp, 0o600)
    renameSync(tmp, file)
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      // never made
    }
    throw new WorkerMcpWriteError('failed', file)
  }
}

/** A file could be written in `dir`: it is a writable folder of ours, or not there yet under one (ensureDir makes it). */
export function writableFolder(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    try {
      const st = lstatSync(d)
      if (!st.isDirectory() || st.isSymbolicLink()) return false
      accessSync(d, constants.W_OK)
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(d) === d) return false
    }
  }
}
