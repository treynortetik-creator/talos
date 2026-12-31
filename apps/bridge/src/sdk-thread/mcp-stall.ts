// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts (runner.open: reopen once with the same input, then keep only its own server), commit dd711edf (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
// With several servers, let the CLI report progress while the runner holds the first message.
// A definition's value (a command line, an env value, a web address) never goes into a post, an audit line, an error or a file: it is
// read only to make a fingerprint that changes when the settings do.
import { createHash } from 'node:crypto'
import { readTextOrNull } from '../fsutil.ts'
import { NYX_SERVER } from '../nyx-agents/entry.ts'
import { lastSignInAt } from './mcp-signin.ts'
import type { Clock, SdkQuery } from './port.ts'
import { bounded, TimedOut } from './runner-util.ts'

/** The server a thread session always keeps: its own inbox and reply tools. */
export const TALOS_SERVER = 'talos-app'

/** The servers Talos writes into the file itself: they are never the owner's, so the owner is never told to fix them. */
export const TALOS_OWNED: ReadonlySet<string> = new Set([TALOS_SERVER, NYX_SERVER])

/** The reduced plan also timed out. */
export const STALL_FAILED_DETAIL = 'The thread still didn’t start after a second try.'

/** Which try this is: the plan as it is (`a`), or the plan without stalled servers (`c`). */
export type StallMode = 'a' | 'c'

/** How long a thread's starts leave out the servers that hung one. */
export const MCP_SKIP_MS = 60 * 60_000

/** Kept with the thread's entry (`sdk_mcp_skip`): when, the fingerprint of the servers' settings then, and their names. */
export type McpSkip = {
  at: number
  key: string
  names: string[]
  untold?: true
  /** Remote servers (web address) that made one start slow, by when: a second slow start in the hour leaves them out, one is not enough. */
  strikes?: Record<string, number>
}

const NAMES_SHOWN = 5
const NAME_MAX = 80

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
export function mcpPlan(path: unknown, readFile: (p: string) => string | null = readTextOrNull) {
  const table = userTable(path, readFile).map(([n, def]) => [n, TALOS_OWNED.has(n) ? null : def] as const)
  // A skip saved before individual status checks covered the whole list. Check it again once.
  const key = createHash('sha256').update('per-server:').update(JSON.stringify(table)).digest('hex')
  const remote = table.filter(([, d]) => isRemote(d)).map(([name]) => name)
  return { key, names: table.map(([name]) => name), remote }
}

/** A server reached over the network (http, sse or a web address), not started by a command on this Mac. */
export const isRemote = (def: unknown): boolean => {
  const d = def as { type?: unknown; url?: unknown } | null
  return d?.type === 'http' || d?.type === 'sse' || (typeof d?.url === 'string' && d.type !== 'stdio')
}

/**
 * What a slow start leaves in the thread's record. A server started by a command goes out after one slow start. A remote one goes out
 * the second time within the hour (a slow network after waking the Mac can fail a healthy one once); several remote servers failing
 * together is the network, so none gets a strike. A remote server that is not slow now loses its strike.
 */
export function afterSlowStart(
  prev: McpSkip | null,
  slow: readonly string[],
  remote: readonly string[],
  key: string,
  now: number,
): McpSkip | null {
  const far = slow.filter((n) => remote.includes(n))
  const struck = far.length > 1 ? [] : far
  const was = prev?.key === key ? (prev.strikes ?? {}) : {}
  const base = prev?.key === key && now >= prev.at && now - prev.at < MCP_SKIP_MS ? prev.names : [] // a standing skip is kept
  const added = slow.filter(
    (n) =>
      !base.includes(n) &&
      (!far.includes(n) || (struck.includes(n) && now - (was[n] ?? -Infinity) < MCP_SKIP_MS && now >= (was[n] ?? now))),
  )
  const out = [...base, ...added]
  const strikes = Object.fromEntries(struck.filter((n) => !added.includes(n)).map((n) => [n, now]))
  if (!out.length && !Object.keys(strikes).length) return null
  return {
    at: base.length && prev ? prev.at : now,
    key,
    names: out,
    ...(added.length || (base.length && prev?.untold) ? { untold: true as const } : {}),
    ...(Object.keys(strikes).length ? { strikes } : {}),
  }
}

/** Is what this thread remembers still true: within the hour, the same settings, and no sign-in since? */
export const skipStands = (skip: McpSkip, key: string, now: number): boolean =>
  now >= skip.at && now - skip.at < MCP_SKIP_MS && skip.key === key && skip.at > lastSignInAt()

/** What the agent is told in a session that started without them. */
export function mcpMissingNote(names: readonly string[]): string {
  const list = names.map((n) => `"${safeMcpName(n)}"`).join(', ')
  return `These MCP servers did not connect when this session started, so none of their tools are available in it: ${list}. Do not say that you can use them or that you did; when a request needs one, say that it is missing.`
}

/** One status call covers all connections. Only names in this plan can be left out. */
export async function waitForServers(
  q: SdkQuery,
  clock: Clock,
  deadline: number,
  names: string[],
  current: () => boolean,
): Promise<string[]> {
  if (!q.mcpServerStatus) return []
  const registering = clock.now() + 1000
  let delay = 50
  while (current()) {
    const left = deadline - clock.now()
    if (left <= 0) throw new TimedOut()
    const rows = await bounded(
      clock,
      q.mcpServerStatus().catch(() => null),
      left,
    )
    if (!rows) return []
    const states = new Map(rows.map((row) => [row.name, row.status]))
    const pending = names.filter((n) => states.get(n) === 'pending')
    const waiting = states.get(TALOS_SERVER) === 'pending'
    // The first reply may arrive before the list is populated. An absent name alone never earns a skip.
    const early = clock.now() < registering && (!states.has(TALOS_SERVER) || names.some((n) => !states.has(n)))
    if (!early && !waiting && !pending.length) return []
    const remaining = deadline - clock.now()
    await new Promise<void>((resolve) => clock.setTimeout(resolve, Math.max(0, Math.min(delay, remaining))))
    if (clock.now() >= deadline) {
      if (waiting) throw new TimedOut()
      return pending
    }
    delay = Math.min(delay * 2, 1000)
  }
  return []
}

/** A start that took longer than this because of a server that then failed is slow enough to leave that server out next time. */
export const SLOW_START_MS = 25_000

/** A start that seems to have taken longer than this crossed a sleep or a clock jump: nothing is blamed on it. */
const CLOCK_JUMP_MS = 120_000

/**
 * The CLI gives up on a server by itself after about 30 s, long before Talos's own limit, and then answers with that server `failed`.
 * So after a slow start, the servers that report `failed` (or are still `pending`) are the ones that cost the time. A fast failure,
 * and a server that needs a sign-in, are never named: only the clock tells them apart, so a start under SLOW_START_MS names none (the measured hang is about 30 s).
 */
export async function slowRows(q: SdkQuery, clock: Clock, startedAt: number, current: () => boolean) {
  const took = clock.now() - startedAt
  if (!q.mcpServerStatus || took < SLOW_START_MS || took > CLOCK_JUMP_MS) return []
  const rows = await bounded(
    clock,
    q.mcpServerStatus().catch(() => null),
    5000,
  ).catch(() => null)
  if (!rows || !current()) return []
  return rows.filter((r) => r.status === 'failed' || r.status === 'pending')
}

/** The names of `slowRows` that are in `names`. */
export async function slowServers(
  q: SdkQuery,
  clock: Clock,
  startedAt: number,
  names: string[],
  current: () => boolean,
) {
  const slow = new Set((await slowRows(q, clock, startedAt, current)).map((r) => r.name))
  return names.filter((n) => slow.has(n))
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

const again = (name: string) => `Talos tries again at the first start after an hour. To try now, restart ${name}.`

const OWN_TOOLS = "Talos's own notes tools"

/**
 * What the owner is told once a session has started without these servers (at most five names, then a count). Only the owner's servers
 * are listed together. The notes tools are mentioned separately.
 */
export function mcpDroppedLine(agent: string, names: readonly string[]): string {
  const theirs = names.filter((n) => !TALOS_OWNED.has(n))
  const own = names.filter((n) => TALOS_OWNED.has(n))
  if (theirs.length === 0) return `${agent} started without ${OWN_TOOLS}. They didn’t connect in time. ${again(agent)}`
  const shown = theirs.slice(0, NAMES_SHOWN).map((n) => `"${safeMcpName(n)}"`)
  const rest = theirs.length - shown.length
  const tail = own.length > 0 ? ` ${OWN_TOOLS} were left out too.` : ''
  if (theirs.length === 1)
    return `${agent} started without the tool server ${shown[0]}. It didn’t connect in time. ${again(agent)}${tail}`
  const list =
    rest > 0
      ? `${shown.join(', ')} and ${rest} more`
      : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1] ?? ''}`
  return `${agent} started without the tool servers ${list}. They didn’t connect in time. ${again(agent)}${tail}`
}
