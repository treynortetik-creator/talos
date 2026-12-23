// Ported from t3code apps/server/src/mcp/AgentMcpServers.ts (parseClaudeJson, jsonEntry, variables), commit 9abb7287 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// "Use servers you already set up in Claude": a read-only look at Claude Code's global config (user `mcpServers`, then each project's own).
// A value written in the file (a token in a header or an env entry) is left behind for the owner to type again; a plain `${VAR}`
// reference comes along as it is. The file is only ever opened for reading. What an answer lists is a name, a kind and a shown address;
// the arguments, the full address (query, sign-in part) and every value stay on this Mac: importing sends the NAME and this file is read
// again here.
import { homedir } from 'node:os'
import {
  clientSecretBlock,
  hasControlChar,
  MCP_ADDED_CANDIDATES_MAX,
  MCP_ADDED_WORDING,
  McpAddedCallbackPort,
  type McpAddedCandidateT,
  McpAddedClientId,
  McpAddedServer,
  type McpAddedServerT,
} from '@talos-app/protocol'

import { claudeConfigFile, mainClaudeDir } from '../claude-dir.ts'
import { readSmallFile } from '../small-file.ts'
import { claudeJsonHome } from '../supervisor/worker-mcp.ts'
import { addedMcpRows } from './store.ts'

/** Claude Code's config is well under this; a bigger file is not read. */
const MAX_CONFIG_BYTES = 16 * 1024 * 1024

// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-...}`) or other text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/

type Rec = Record<string, unknown>
const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const stringOf = (v: unknown) => (typeof v === 'string' ? v : undefined)

/** Written values stay behind for the owner to enter again (their names go in `toEnter`); a plain reference comes along. */
function variables(record: unknown, toEnter: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isRecord(record)) return out
  for (const [name, value] of Object.entries(record)) {
    if (typeof value !== 'string') continue
    if (REFERENCE.test(value)) out[name] = value
    else {
      toEnter.push(name)
      out[name] = ''
    }
  }
  return out
}

/** The id of a pre-registered OAuth client, trimmed; one that is empty, too long or holds a control character is ignored, and the server still imports. */
function clientIdOf(oauth: unknown): string | undefined {
  if (!isRecord(oauth)) return undefined
  const id = McpAddedClientId.safeParse(stringOf(oauth.clientId)?.trim())
  return id.success && !hasControlChar(id.data) ? id.data : undefined
}

/** The redirect port a web address server was set up with (`claude mcp add --callback-port`) comes along; an unusable one is ignored. */
function withCallbackPort(server: McpAddedServerT, oauth: unknown): McpAddedServerT {
  if (server.type !== 'http' || !isRecord(oauth)) return server
  const port = McpAddedCallbackPort.safeParse(oauth.callbackPort)
  return port.success ? { ...server, oauth: { ...server.oauth, callback_port: port.data } } : server
}

export type Found = { server: McpAddedServerT; project?: string; toEnter: string[] }
export type ParsedClaudeJson = { found: Found[]; leftOut: number }

function entry(name: string, e: unknown, project: string | undefined): Found | 'left_out' | undefined {
  if (!isRecord(e)) return undefined
  // a server the owner switched off in Claude stays off: it is not offered
  if (e.disabled === true || e.enabled === false) return undefined
  const toEnter: string[] = []
  const command = stringOf(e.command)
  let raw: unknown
  if (command !== undefined) {
    const args = Array.isArray(e.args) ? e.args.filter((a): a is string => typeof a === 'string') : []
    raw = { name, type: 'stdio', command, args, env: variables(e.env, toEnter) }
  } else {
    const url = stringOf(e.url) ?? stringOf(e.serverUrl) ?? stringOf(e.httpUrl)
    if (url === undefined) return undefined
    // a streaming-events (sse) server is a kind Talos does not add
    if (e.type === 'sse') return 'left_out'
    // A pre-registered OAuth client (`claude mcp add --client-id`) comes along: the id is not a secret. A client secret is never read from the file.
    const clientId = clientIdOf(e.oauth)
    raw = {
      name,
      type: 'http',
      url,
      headers: variables(e.headers, toEnter),
      ...(clientId ? { oauth: { client_id: clientId } } : {}),
    }
  }
  const ok = McpAddedServer.safeParse(raw)
  if (!ok.success) return 'left_out'
  return { server: withCallbackPort(ok.data, e.oauth), ...(project ? { project } : {}), toEnter }
}

function servers(table: unknown, project?: string): Array<Found | 'left_out'> {
  if (!isRecord(table)) return []
  return Object.entries(table).flatMap(([name, e]) => entry(name, e, project) ?? [])
}

/** Claude's `.claude.json`: user servers, then each project's own. One entry per name, the first winning. */
export function parseClaudeJson(text: string, shortFolder: (p: string) => string = (p) => p): ParsedClaudeJson {
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch {
    return { found: [], leftOut: 0 }
  }
  if (!isRecord(file)) return { found: [], leftOut: 0 }
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : []
  const all = [
    ...servers(file.mcpServers),
    ...projects.flatMap(([folder, p]) => (isRecord(p) ? servers(p.mcpServers, shortFolder(folder)) : [])),
  ]
  const seen = new Set<string>()
  const found: Found[] = []
  let leftOut = 0
  for (const f of all) {
    if (f === 'left_out') leftOut++
    else if (!seen.has(f.server.name)) {
      seen.add(f.server.name)
      found.push(f)
    }
  }
  return { found, leftOut }
}

export type ClaudeSetup = { ok: true; candidates: McpAddedCandidateT[]; leftOut: number } | { ok: false; error: string }

/**
 * Whether Claude's own setup (the user's servers or any project's) has a tool of this name at this address, switched off or not. Claude
 * keeps its sign-in under the same key as Talos's copy of it. Undefined: the file could not be read, so nobody knows.
 */
export function claudeSetupHas(
  o: { env: Record<string, string | undefined>; userHome: string },
  tool: { name: string; url: string },
): boolean | undefined {
  const claudeDir = mainClaudeDir(o.env as Record<string, string>, o.userHome)
  const raw = readSmallFile(claudeConfigFile(claudeJsonHome(o.env, o.userHome, claudeDir), claudeDir), MAX_CONFIG_BYTES)
  if (raw.kind === 'absent') return false
  if (raw.kind !== 'data') return undefined
  let file: unknown
  try {
    file = JSON.parse(raw.text)
  } catch {
    return undefined
  }
  if (!isRecord(file)) return undefined
  const has = (table: unknown) => {
    const e = isRecord(table) && Object.hasOwn(table, tool.name) ? table[tool.name] : undefined
    return isRecord(e) && [e.url, e.serverUrl, e.httpUrl].includes(tool.url)
  }
  return (
    has(file.mcpServers) ||
    (isRecord(file.projects) && Object.values(file.projects).some((p) => isRecord(p) && has(p.mcpServers)))
  )
}

type ClaudeRead = { ok: true; parsed: ParsedClaudeJson } | { ok: false; error: string }

/** Reads Claude Code's global config (never writes it). */
function readClaudeSetup(o: { env: Record<string, string | undefined>; userHome?: string }): ClaudeRead {
  const userHome = o.userHome ?? homedir()
  const claudeDir = mainClaudeDir(o.env as Record<string, string>, userHome)
  const file = claudeConfigFile(claudeJsonHome(o.env, userHome, claudeDir), claudeDir)
  const raw = readSmallFile(file, MAX_CONFIG_BYTES)
  if (raw.kind === 'absent') return { ok: true, parsed: { found: [], leftOut: 0 } }
  if (raw.kind !== 'data') return { ok: false, error: MCP_ADDED_WORDING.importFailed }
  const home = userHome.replace(/\/+$/, '')
  return {
    ok: true,
    parsed: parseClaudeJson(raw.text, (p) => (home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p)),
  }
}

/** What could be added, as an answer shows it: a name, a kind, a shown address and the names of the values to type again. `added` names the tools already in Talos's list. */
export function claudeSetupCandidates(o: {
  env: Record<string, string | undefined>
  userHome?: string
  added: ReadonlySet<string>
}): ClaudeSetup {
  const r = readClaudeSetup(o)
  if (!r.ok) return r
  const { found, leftOut } = r.parsed
  const candidates = found.slice(0, MCP_ADDED_CANDIDATES_MAX).map((f): McpAddedCandidateT => {
    const row = addedMcpRows([f.server])[0]
    return {
      name: f.server.name,
      type: f.server.type,
      target: row?.target ?? '',
      ...(f.project ? { project: f.project.slice(0, 500) } : {}),
      values_to_enter: f.toEnter.slice(0, 60),
      // only that there is one: whether Claude also holds a secret for it is not looked at
      ...(f.server.type === 'http' && f.server.oauth?.client_id ? { has_client_id: true } : {}),
      added: o.added.has(f.server.name),
    }
  })
  return { ok: true, candidates, leftOut: leftOut + Math.max(0, found.length - candidates.length) }
}

/**
 * The tool named `name` as Claude's own setup has it, read again here. A written value was left behind: `values` (what the owner typed
 * again, by header or variable name) fills each blank, and a blank left unfilled is refused. A value for any other name is ignored.
 * `clientSecret` (typed by the owner, never read from the file) joins the tool's own client id, and is refused when the tool has none.
 */
export function importFromClaude(o: {
  env: Record<string, string | undefined>
  userHome?: string
  name: string | undefined
  values: Record<string, string> | undefined
  clientSecret?: string | undefined
}): { ok: true; server: McpAddedServerT } | { ok: false; error: string } {
  const r = readClaudeSetup(o)
  if (!r.ok) return r
  const f = r.parsed.found.find((x) => x.server.name === o.name)
  if (!f) return { ok: false, error: MCP_ADDED_WORDING.importGone }
  const fill = (vars: Record<string, string>) => {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(vars)) out[k] = v === '' && f.toEnter.includes(k) ? (o.values?.[k] ?? '') : v
    return out
  }
  const s = f.server
  const client = s.type === 'http' && s.oauth?.client_id ? s.oauth : undefined
  // the setup may have changed since it was shown: a typed secret is never dropped without a word
  if (o.clientSecret && !client) return { ok: false, error: MCP_ADDED_WORDING.importNoClient }
  // nor kept where it could never reach Claude
  const block = o.clientSecret && s.type === 'http' ? clientSecretBlock(s) : undefined
  if (block) return { ok: false, error: block }
  const server =
    s.type === 'stdio'
      ? { ...s, env: fill(s.env) }
      : {
          ...s,
          headers: fill(s.headers),
          ...(client && o.clientSecret ? { oauth: { ...client, client_secret: o.clientSecret } } : {}),
        }
  const filled = server.type === 'stdio' ? server.env : server.headers
  if (f.toEnter.some((n) => !filled[n])) return { ok: false, error: MCP_ADDED_WORDING.importValues }
  const ok = McpAddedServer.safeParse(server)
  return ok.success ? { ok: true, server: ok.data } : { ok: false, error: MCP_ADDED_WORDING.invalid }
}
