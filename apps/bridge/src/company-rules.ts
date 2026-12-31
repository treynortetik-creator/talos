// The company rules (Claude Code's managed settings) that stop Talos, named for the owner (#2507). Read only: Talos never changes a
// rule or gets round it. The names are Claude Code's own (code.claude.com/docs, settings-reference and managed-mcp, read 2026-12-23),
// and the SDK's `resolveSettings` reads them as Claude Code does (a configuration profile, else the files). It keeps the first macOS
// profile it reads for the life of its process, so each look runs it in a process of its own.
import { existsSync } from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import type { Settings } from '@anthropic-ai/claude-agent-sdk'
import { smallText } from './fsutil.ts'
import { runApart } from './run-apart.ts'
import { billingNames, childConfigDir, MANAGED_SETTINGS, SDK_SETTINGS_MAX_BYTES } from './sdk-thread/checks.ts'

type Env = Record<string, string | undefined>
type Server = { command?: unknown; args?: unknown }

/**
 * How a session gets the talos-app server: `inside` (SDK Main: in process, which no server rule blocks), `folder` (the agent folder's
 * .mcp.json: Main in the terminal) or `flag` (`--mcp-config`: a thread with its own session).
 */
export type TalosServer = { via: 'inside' } | { via: 'folder' | 'flag'; server?: Server | undefined }

export type ManagedRules = {
  /** The managed settings on this computer. */
  managed: Settings
  /** The allowed servers of every settings file: they add up unless `allowManagedMcpServersOnly` is on. */
  allowed: NonNullable<Settings['allowedMcpServers']>
  /** managed-mcp.json: the only servers that load when it is there; null when it is not. */
  onlyServers: Record<string, unknown> | null
}

const ask = (what: string, rule: string) => `Your company's rules for Claude ${what}. Ask your IT team about "${rule}".`
const UNREAD = "Talos could not read your company's rules for Claude, so your agent can't run safely. Ask your IT team."

const isLocked = (v: Settings['strictPluginOnlyCustomization'], what: 'hooks' | 'mcp') =>
  v === true || (Array.isArray(v) && v.includes(what))

/** The rule that turns off Talos's protection hooks, as one sentence. Rules a program makes cannot be read, so they count as one. */
export function hooksRule({ managed: m }: ManagedRules): string | null {
  const off = (rule: string) => ask("turn off the safety checks Talos needs, so your agent can't run safely", rule)
  if (m.disableAllHooks === true) return off('disableAllHooks')
  if (m.allowManagedHooksOnly === true) return off('allowManagedHooksOnly')
  if (isLocked(m.strictPluginOnlyCustomization, 'hooks')) return off('strictPluginOnlyCustomization')
  if (m.policyHelper) return ask("come from a program Talos can't read, so your agent can't run safely", 'policyHelper')
  return null
}

/** The rule that keeps the talos-app server out of a session, as one sentence. */
export function serverRule(r: ManagedRules, how: TalosServer): string | null {
  if (how.via === 'inside') return null
  const m = r.managed
  const off = (rule: string) => ask('block the connection Talos needs for messages', rule)
  if (r.onlyServers && (how.via === 'flag' || !Object.hasOwn(r.onlyServers, 'talos-app')))
    return off('managed-mcp.json')
  if (how.via === 'flag' && m.disableSideloadFlags === true) return off('disableSideloadFlags')
  if (how.via === 'folder' && isLocked(m.strictPluginOnlyCustomization, 'mcp'))
    return off('strictPluginOnlyCustomization')
  const args = Array.isArray(how.server?.args) ? how.server.args : []
  const line = JSON.stringify([how.server?.command, ...args])
  const names = (e: { serverName?: string }) => e.serverName === 'talos-app'
  const runs = (e: { serverCommand?: string[] }) => JSON.stringify(e.serverCommand) === line
  if (m.deniedMcpServers?.some((e) => names(e) || runs(e))) return off('deniedMcpServers')
  if (m.allowedMcpServers) {
    const list = m.allowManagedMcpServersOnly === true ? m.allowedMcpServers : r.allowed
    // once one entry names a command, a server started by a command must match such an entry; a name alone no longer counts
    if (!list.some(list.some((e) => e.serverCommand) ? runs : names)) return off('allowedMcpServers')
  }
  return null
}

/** The managed key or provider, which Talos never runs on, as one sentence. */
export function keyRule({ managed }: ManagedRules): string | null {
  const names = billingNames(JSON.stringify(managed)) ?? []
  return names.length ? ask("set a key or provider that Talos can't use", names.join(', ')) : null
}

const parsed = (path: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(smallText(path, SDK_SETTINGS_MAX_BYTES) ?? '')
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function managedPlaces(env: Env) {
  const plist = 'com.anthropic.claudecode.plist'
  const dirs = MANAGED_SETTINGS.map((p) => dirname(p))
  let user = ''
  try {
    user = userInfo().username
  } catch {
    // no name: only the Mac's own profile is looked for
  }
  return {
    server: join(childConfigDir(env) ?? '/nonexistent', 'remote-settings.json'),
    onlyServers: dirs.map((d) => join(d, 'managed-mcp.json')),
    rest: [
      ...MANAGED_SETTINGS,
      ...dirs.map((d) => join(d, 'managed-settings.d')),
      join('/Library/Managed Preferences', plist),
      ...(user ? [join('/Library/Managed Preferences', user, plist)] : []),
    ],
  }
}

/** What the rules above read and no more: no key's or setting's value leaves the process that read it. */
function needed(s: Settings): Settings {
  const server = (e: { serverName?: string; serverCommand?: string[] }) => ({
    serverName: e.serverName,
    serverCommand: e.serverCommand,
  })
  const keys = (billingNames(JSON.stringify(s)) ?? []).filter((n) => n.startsWith('env.'))
  return {
    // Only copy prohibitions, so a second managed source can't erase one from the first.
    ...(s.disableAutoMode || (s.permissions as { disableAutoMode?: unknown } | undefined)?.disableAutoMode
      ? { disableAutoMode: 'disable' }
      : {}),
    ...(s.permissions?.disableBypassPermissionsMode
      ? { permissions: { disableBypassPermissionsMode: 'disable' } }
      : {}),
    disableAllHooks: s.disableAllHooks,
    allowManagedHooksOnly: s.allowManagedHooksOnly,
    strictPluginOnlyCustomization: s.strictPluginOnlyCustomization,
    policyHelper: s.policyHelper && {},
    disableSideloadFlags: s.disableSideloadFlags,
    allowManagedMcpServersOnly: s.allowManagedMcpServersOnly,
    deniedMcpServers: s.deniedMcpServers?.map(server),
    allowedMcpServers: s.allowedMcpServers?.map(server),
    ...('apiKeyHelper' in s ? { apiKeyHelper: s.apiKeyHelper ? 'set' : '' } : {}),
    ...(s.env ? { env: Object.fromEntries(keys.map((n) => [n.slice(4), 'set'])) } : {}),
  } as Settings
}

const savedCopy = (path: string): Record<string, unknown> | null => {
  const found = parsed(path)
  return found && Object.keys(found).length === 0 ? null : found
}

/** Runs in the look's own process (the end of this file). */
async function lookNow(cwd: string, serverPath: string) {
  const { resolveSettings } = await import('@anthropic-ai/claude-agent-sdk')
  const fromServer = savedCopy(serverPath)
  const { sources } = await resolveSettings({ cwd })
  // The server's saved copy is read on its own: nobody can tell here whether Claude Code will use it, so the rules of both count.
  const saved = fromServer
    ? (await resolveSettings({ settingSources: [], serverManagedSettings: fromServer as Settings })).sources
    : []
  const all = [...sources, ...saved]
  return {
    managed: all.filter((s) => s.source === 'managed').map((s) => needed(s.settings)),
    allowed: all.flatMap((s) => needed(s.settings).allowedMcpServers ?? []),
  }
}

async function lookApart(cwd: string, serverPath: string): Promise<Awaited<ReturnType<typeof lookNow>>> {
  return JSON.parse(await runApart(import.meta.path, [cwd, serverPath]))
}

/** The company rules on this computer: null when there are none, `unread` when they are there and cannot be read. */
export async function readCompanyRules(o: { env: Env; cwd: string }): Promise<ManagedRules | 'unread' | null> {
  const places = managedPlaces(o.env)
  // most computers have none of these, and then no process is started; a saved server copy of `{}` holds no rule
  const saved = existsSync(places.server) && !(parsed(places.server) && !savedCopy(places.server))
  if (!saved && ![...places.onlyServers, ...places.rest].some((p) => existsSync(p))) return null
  try {
    // a second try: one slow look on a busy computer must not stop a thread
    const look = () => lookApart(o.cwd, places.server)
    const { managed, allowed } = await look().catch(look)
    const only = places.onlyServers.map(parsed).find((f) => f !== null)?.mcpServers
    return {
      managed: Object.assign({}, ...managed),
      allowed,
      onlyServers: only && typeof only === 'object' ? (only as Record<string, unknown>) : null,
    }
  } catch {
    return 'unread'
  }
}

/** The sentence for the first rule that turns off Talos's protection, else keeps its server out, else sets a key; null when none does. */
export function companyRuleSentence(r: ManagedRules | 'unread' | null, how: TalosServer, mode?: string): string | null {
  if (r === null) return null
  if (r === 'unread') return UNREAD
  if (
    (mode === 'auto' && r.managed.disableAutoMode) ||
    (mode === 'bypassPermissions' && r.managed.permissions?.disableBypassPermissionsMode)
  )
    return 'Your company doesn’t allow that permission setting.'
  return hooksRule(r) ?? serverRule(r, how) ?? keyRule(r)
}

export type CompanyRuleCheck = (o: { env: Env; cwd: string; how: TalosServer; mode?: string }) => Promise<string | null>
export const companyRule: CompanyRuleCheck = async (o) => companyRuleSentence(await readCompanyRules(o), o.how, o.mode)

if (import.meta.main) {
  const [cwd = '', serverPath = ''] = process.argv.slice(2)
  process.stdout.write(JSON.stringify(await lookNow(cwd, serverPath)))
}
