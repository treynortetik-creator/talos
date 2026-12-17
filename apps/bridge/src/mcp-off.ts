// The MCP servers the owner switched off with `/mcp disable <name>`, kept across a restart. `<home>/mcp-off.json` holds `{ "mcp_off": [names] }`;
// Main's launch (guards/main-launch.ts) and every thread's (supervisor/worker-spec.ts) add the names to `deniedMcpServers` on top of the
// always-denied ones, so a server that was switched off stays off after the session restarts. `/mcp enable` removes the name. The always-denied
// servers (MCP_ALWAYS_DENIED) are never taken out by this list: it only ever adds. The idea (a denied-servers list in the flag settings) is the
// one T3 uses for its tool switches (THIRD_PARTY_NOTICES.md); the file, the checks and the code are Talos's own.

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_MCP_APP } from '@talos-app/protocol'
import { writeFileAtomic } from './fsutil.ts'

/** Most names the list holds, and the longest one: a bigger file or name is not the owner's doing, and is left out. */
export const MCP_OFF_MAX_NAMES = 64
export const MCP_OFF_MAX_NAME = 80
const MCP_OFF_MAX_BYTES = 16 * 1024
/** What an SDK server name is made of (config keys, a claude.ai connector's `claude.ai Gmail`, a plugin's `plugin:<plugin>:<server>`; up to the protocol's MCP_NAME_MAX of 80): no quote, bracket or control character. */
const NAME = /^[A-Za-z0-9_.-](?:[A-Za-z0-9 :_.-]{0,78}[A-Za-z0-9_.-])?$/

export const mcpOffPath = (home: string) => join(home, 'mcp-off.json')

export const validMcpOffName = (n: unknown): n is string =>
  typeof n === 'string' && n.length <= MCP_OFF_MAX_NAME && NAME.test(n)

/** The valid, distinct names out of any value, in order, capped. */
export function cleanMcpOff(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const n of v) if (validMcpOffName(n) && n !== WORKER_MCP_APP && !out.includes(n)) out.push(n) // Talos's own server is never off
  return out.slice(0, MCP_OFF_MAX_NAMES)
}

/**
 * The names switched off, read now. A missing file is no names; one that is too big, not JSON or not the right shape is no names too, with one
 * line to `log`: a bad file never stops a launch and never denies more than the valid names in it.
 */
export function readMcpOff(
  home: string,
  log: (line: string) => void = (l) => process.stderr.write(`${l}\n`),
): string[] {
  const path = mcpOffPath(home)
  try {
    let size: number
    try {
      size = statSync(path).size
    } catch {
      return [] // not there: nothing is off
    }
    if (size > MCP_OFF_MAX_BYTES) {
      log(`mcp-off: ${path} is too big (${size} bytes); no server is switched off by it`)
      return []
    }
    const o = JSON.parse(readFileSync(path, 'utf8')) as { mcp_off?: unknown } | null
    if (typeof o !== 'object' || o === null || !Array.isArray(o.mcp_off)) {
      log(`mcp-off: ${path} has no mcp_off list; no server is switched off by it`)
      return []
    }
    return cleanMcpOff(o.mcp_off)
  } catch (e) {
    log(`mcp-off: ${path} cannot be read (${(e as Error).name}); no server is switched off by it`)
    return []
  }
}

/** Switch `name` off (`off`) or on again; written atomically. A name that is not a valid server name is refused (throws). */
export function setMcpOff(home: string, name: string, off: boolean, log?: (line: string) => void): void {
  if (!validMcpOffName(name)) throw new Error('not a server name')
  if (off && name === WORKER_MCP_APP) throw new Error('Talos’s own server stays on')
  const now = readMcpOff(home, log)
  const next = off
    ? now.includes(name)
      ? now
      : [...now, name].slice(-MCP_OFF_MAX_NAMES)
    : now.filter((n) => n !== name)
  writeFileAtomic(mcpOffPath(home), `${JSON.stringify({ mcp_off: next }, null, 2)}\n`, 0o600)
}

/** `deniedMcpServers` entries with `names` added, each once; what was in the list stays (a union, never a replacement). */
export function withMcpOff(denied: readonly unknown[], names: readonly string[]): unknown[] {
  const out = [...denied]
  for (const n of names)
    if (!out.some((d) => (d as { serverName?: unknown } | null)?.serverName === n)) out.push({ serverName: n })
  return out
}

const LAUNCHED = new WeakMap<object, readonly string[]>()

/**
 * The names the session's query was launched with switched off (mcp-off.json then), kept per session. Another session's `/mcp enable` takes
 * a name out of the shared file, but this session never started that server: it stays listed (Off, or Starting once enabled) until it restarts.
 * Read on the first call for the session; the runner calls it right after launch so the first call is that of the launch.
 */
export function launchOffOf(session: object, home: string | undefined): readonly string[] {
  const have = LAUNCHED.get(session)
  if (have) return have
  const names = home ? readMcpOff(home) : []
  LAUNCHED.set(session, names)
  return names
}
