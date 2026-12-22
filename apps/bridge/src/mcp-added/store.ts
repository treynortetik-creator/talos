// The tools the owner added from the app: Talos's own list, kept in the Talos folder next to config.json (`mcp-added.json`, 0600).
// It is read by the bridge (to answer the app) and by the supervisor (to hand the list to Main and to a thread's allow list), so it is
// a file and not a memory. Writes are whole-file and atomic. Claude's own config files (~/.claude.json, a .mcp.json) are never opened for
// writing here. A value in a server (a header, an env value, a client secret) never leaves through a log line, an audit field or an
// error: only names do.
import { join } from 'node:path'
import {
  MCP_ADDED_FILE,
  MCP_ADDED_MAX,
  MCP_ADDED_WORDING,
  type McpAddedRowT,
  type McpAddedServerT,
  parseMcpAddedFile,
} from '@talos-app/protocol'
import { writeJsonAtomic } from '../fsutil.ts'
import { readMcpOff, setMcpOff } from '../mcp-off.ts'
import { readSmallFile } from '../small-file.ts'

/** A list this big is not read: fifty tools of a few KB each are far below it. */
const MAX_FILE_BYTES = 2 * 1024 * 1024

export const addedMcpPath = (home: string) => join(home, MCP_ADDED_FILE)

export type AddedList = {
  servers: McpAddedServerT[]
  /** The file is there but could not be read as a list (a link, a pipe, too big, not JSON): nothing is changed until the owner looks. */
  unreadable: boolean
  /** Entries left out of what was read (a newer or damaged one). */
  dropped: number
}

export function readAddedMcp(home: string): AddedList {
  const raw = readSmallFile(addedMcpPath(home), MAX_FILE_BYTES)
  if (raw.kind === 'absent') return { servers: [], unreadable: false, dropped: 0 }
  if (raw.kind !== 'data') return { servers: [], unreadable: true, dropped: 0 }
  try {
    const r = parseMcpAddedFile(JSON.parse(raw.text))
    return { ...r, unreadable: false }
  } catch {
    return { servers: [], unreadable: true, dropped: 0 }
  }
}

/** The list's servers only (the supervisor's read): an unreadable file is an empty list there, and the app's list says why. */
export const addedMcpServers = (home: string): McpAddedServerT[] => readAddedMcp(home).servers

export type Change = { ok: true; servers: McpAddedServerT[] } | { ok: false; error: string }

function save(home: string, servers: McpAddedServerT[]): Change {
  try {
    writeJsonAtomic(addedMcpPath(home), { v: 1, servers }, 0o600)
    return { ok: true, servers }
  } catch {
    return { ok: false, error: MCP_ADDED_WORDING.saveFailed }
  }
}

/** Adds `server` (already checked by the schema). A name already there is refused, never replaced. */
export function addMcpServer(home: string, server: McpAddedServerT): Change {
  const cur = readAddedMcp(home)
  // a file that is there but unreadable is never written over: the owner's tools in it may be fine
  if (cur.unreadable) return { ok: false, error: MCP_ADDED_WORDING.unreadable }
  if (cur.servers.some((s) => s.name === server.name)) return { ok: false, error: MCP_ADDED_WORDING.taken }
  if (cur.servers.length >= MCP_ADDED_MAX) return { ok: false, error: MCP_ADDED_WORDING.full }
  return save(home, [...cur.servers, server])
}

export function removeMcpServer(home: string, name: string): Change {
  const cur = readAddedMcp(home)
  if (cur.unreadable) return { ok: false, error: MCP_ADDED_WORDING.unreadable }
  if (!cur.servers.some((s) => s.name === name)) return { ok: false, error: MCP_ADDED_WORDING.gone }
  // A removed tool is no longer off: left in mcp-off.json it would stay listed as a ghost "Off" row (withOffServers) and a tool added
  // later under the same name would start denied. The off name goes first: if that write fails, the tool is still listed and Remove can
  // be tried again.
  const wasOff = readMcpOff(home, () => {}).includes(name)
  try {
    if (wasOff) setMcpOff(home, name, false, () => {})
  } catch {
    return { ok: false, error: MCP_ADDED_WORDING.saveFailed }
  }
  const saved = save(
    home,
    cur.servers.filter((s) => s.name !== name),
  )
  // the tool is still there, so it stays off
  if (!saved.ok && wasOff) {
    try {
      setMcpOff(home, name, true, () => {})
    } catch {
      // the answer already says the save failed
    }
  }
  return saved
}

const hasValue = (r: Record<string, string>) => Object.values(r).some((v) => v.length > 0 && !/^\$\{[^}]*\}$/.test(v))

/** An address as an answer shows it: the scheme and host only. A sign-in part, the path and the query string can each carry a key. */
export function shownAddress(url: string): string {
  try {
    const u = new URL(url)
    return `${u.protocol}//${u.host}`.slice(0, 300)
  } catch {
    return ''
  }
}

/** A command as an answer shows it: the file name only (its folder can name the owner's home). */
const shownCommand = (command: string): string => (command.split(/\s+/)[0] ?? '').split('/').pop()?.slice(0, 300) ?? ''

/** What an answer shows of the list: the name, the kind, where it points, and whether it holds a secret. Never a value. */
export function addedMcpRows(servers: readonly McpAddedServerT[]): McpAddedRowT[] {
  return servers.map((s) =>
    s.type === 'stdio'
      ? {
          name: s.name,
          type: 'stdio',
          target: shownCommand(s.command),
          has_secrets: hasValue(s.env),
        }
      : {
          name: s.name,
          type: 'http',
          target: shownAddress(s.url),
          has_secrets: hasValue(s.headers) || !!s.oauth?.client_secret,
        },
  )
}
