// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts (runner.open: reopen once with the same input, then keep only its own server), commit dd711edf (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// A resumed session starts on the blocking MCP connect (MCP_CONNECTION_NONBLOCKING=0, query-environment.ts), so the CLI answers nothing
// until every MCP server has connected, and one dead server leaves the start waiting for ever. After one minute the runner starts with
// only the talos-app server, and for an hour the thread's starts go straight to that. Which server hung cannot be known, so every user
// server of the file is reported as left out. This file holds the decisions and the words; runner.ts does the starting.
//
// A definition's value (a command line, an env value, a web address) never goes into a post, an audit line, an error or a file: it is
// read only to make a fingerprint that changes when the settings do.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { NYX_SERVER } from '../nyx-agents/entry.ts'
import { lastSignInAt } from './mcp-signin.ts'
import { blocksOnMcpConnect } from './query-environment.ts'

/** The server a thread session always keeps: its own inbox and reply tools. */
export const TALOS_SERVER = 'talos-app'

/** The servers Talos writes into the file itself: they are never the owner's, so the owner is never told to fix them. */
export const TALOS_OWNED: ReadonlySet<string> = new Set([TALOS_SERVER, NYX_SERVER])

/** The detail of a start that did not come up even with talos-app alone (a cause that can still be retried: `init_timeout`). */
export const STALL_FAILED_DETAIL = 'the session did not finish starting in time, even with only the talos-app server'

/** Which try this is: the plan as it is (`a`), or the plan with talos-app alone (`c`). */
export type StallMode = 'a' | 'c'

/** What to do when this try's init did not answer in time: go on with the next try, or (`none`) fail as a start always did. */
export type StallStep = 'only_talos' | 'give_up' | 'none'

/** How long a thread's starts leave out the servers that hung one. */
export const MCP_SKIP_MS = 60 * 60_000

/** Kept with the thread's entry (`sdk_mcp_skip`): when, the fingerprint of the servers' settings then, and their names. */
export type McpSkip = { at: number; key: string; names: string[]; untold?: true }

const NAMES_SHOWN = 5
const NAME_MAX = 80

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}

/** The plan's server table, talos-app left out; empty when the start has no file or it does not read as one. */
function userTable(path: unknown, readFile: (p: string) => string | null): Array<[string, unknown]> {
  if (typeof path !== 'string') return []
  try {
    const text = readFile(path)
    const table = text === null ? null : (JSON.parse(text) as { mcpServers?: unknown } | null)?.mcpServers
    if (!table || typeof table !== 'object' || Array.isArray(table)) return []
    return Object.entries(table).filter(([n]) => n !== TALOS_SERVER)
  } catch {
    return []
  }
}

/** The fingerprint of the servers' settings. Talos's own entries count by name: what it writes in them may differ at every start. */
export function mcpKey(path: unknown, readFile: (p: string) => string | null = readText): string {
  const table = userTable(path, readFile).map(([n, def]) => [n, TALOS_OWNED.has(n) ? null : def])
  return createHash('sha256').update(JSON.stringify(table)).digest('hex')
}

/** Is what this thread remembers still true: within the hour, the same settings, and no sign-in since? */
export const skipStands = (skip: McpSkip, key: string, now: number): boolean =>
  now >= skip.at && now - skip.at < MCP_SKIP_MS && skip.key === key && skip.at > lastSignInAt()

/** What the agent is told in a session that started without them. */
export function mcpMissingNote(names: readonly string[]): string {
  const list = names.map((n) => `"${safeMcpName(n)}"`).join(', ')
  return `These MCP servers did not connect when this session started, so none of their tools are available in it: ${list}. Do not say that you can use them or that you did; when a request needs one, say that it is missing.`
}

/**
 * The server names in the plan's `--mcp-config` file, talos-app left out: the table's keys only, never a definition. Empty when the
 * start has no file, the file cannot be read or is not JSON, or it has no table.
 */
export function userMcpServers(
  options: { extraArgs?: Record<string, string | null | undefined> },
  readFile: (p: string) => string | null = readText,
): string[] {
  return userTable(options.extraArgs?.['mcp-config'], readFile).map(([n]) => n)
}

/**
 * The next step after a try whose init did not answer in time. Only a resumed start on the blocking connect that has a server besides
 * talos-app is chained; anything else fails as it always did.
 */
export function stallStep(
  mode: StallMode,
  options: { resume?: string; env?: Record<string, string | undefined> },
  names: readonly string[],
): StallStep {
  if (mode === 'c') return 'give_up'
  return options.resume !== undefined && blocksOnMcpConnect(options.env) && names.length > 0 ? 'only_talos' : 'none'
}

/** Control characters, line and paragraph separators, zero-width marks and the characters that reorder text. */
const hidden = (c: number): boolean =>
  c < 0x20 ||
  (c >= 0x7f && c <= 0x9f) ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x2028 && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069) ||
  c === 0xfeff

/** A server name as the owner may be shown it: the characters that can break a line or reorder text are removed, at most 80 are kept. */
export function safeMcpName(name: string): string {
  const kept = Array.from(name).filter((ch) => !hidden(ch.codePointAt(0) ?? 0))
  // only plain name characters stay: a quote or a bracket in a plugin's name could fake a second name or a link
  const plain = kept.map((ch) => (/[A-Za-z0-9 ._:@/+-]/.test(ch) ? ch : '?'))
  const cut = plain.slice(0, NAME_MAX).join('')
  return cut === '' ? '(unnamed)' : cut
}

const AGAIN =
  'To get them back now, restart this thread. Talos also tries them again by itself after an hour, or when their settings change or you sign in to a server.'

const WHERE = `where it is defined (the agent folder's or thread folder's .mcp.json, your Claude user settings, or its plugin), or take it off this thread's tool list. ${AGAIN}`

const OWN_TOOLS = "Talos's own notes tools"

/**
 * What the owner is told once a session has started without these servers (at most five names, then a count). Only the owner's servers
 * are named and blamed; Talos's own are said apart, with no advice to fix anything.
 */
export function mcpDroppedLine(agent: string, names: readonly string[]): string {
  const theirs = names.filter((n) => !TALOS_OWNED.has(n))
  const own = names.filter((n) => TALOS_OWNED.has(n))
  if (theirs.length === 0)
    return `${agent} started without ${OWN_TOOLS} (${own.map((n) => `"${safeMcpName(n)}"`).join(', ')}): they did not finish connecting within a minute. ${AGAIN}`
  const shown = theirs.slice(0, NAMES_SHOWN).map((n) => `"${safeMcpName(n)}"`)
  const rest = theirs.length - shown.length
  const tail = own.length > 0 ? ` ${OWN_TOOLS} were left out too.` : ''
  if (theirs.length === 1)
    return `${agent} started without the MCP server ${shown[0]}: it did not finish connecting within a minute. Fix or remove it ${WHERE}${tail}`
  const list =
    rest > 0
      ? `${shown.join(', ')} and ${rest} more`
      : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1] ?? ''}`
  return `${agent} started without its MCP servers ${list}: the session did not finish connecting them within a minute, and Talos cannot tell which one hung, so all were left out. Fix or remove the broken one ${WHERE}${tail}`
}
