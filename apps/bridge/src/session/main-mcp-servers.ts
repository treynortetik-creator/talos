// The tool servers of an SDK Main, from its host to the app. Main's host (supervisor/main-sdk.ts) is its own process: it writes the
// SDK's `mcpServerStatus()` answer to one small file when the session starts and after every /mcp command, and the bridge reads
// that file and sends `session.mcp_servers` (never stored; the relay holds the last one in memory while the Mac is connected; sent again now and then so a late app is filled in).
// A tmux Main has no host and no file: its tools stay with the mod's inventory.
import { join } from 'node:path'
import { MCP_SERVERS_HEARTBEAT_MS, type McpServerEntryT, McpServerList } from '@talos-app/protocol'
import { readJsonFile, snapshotWriter } from '../fsutil.ts'

export const MAIN_MCP_SERVERS_FILE = 'run/main-mcp-servers'

const save = snapshotWriter()

/** Host side: the list as Main's session last said it. Never throws (a failed write is told by the next one). */
export function writeMainMcpServers(home: string, session: string, at: number, servers: McpServerEntryT[]): boolean {
  try {
    save(
      join(home, MAIN_MCP_SERVERS_FILE),
      at,
      (stamp) => `${JSON.stringify({ v: 1, session, at: stamp, servers }, null, 2)}\n`,
    )
    return true
  } catch {
    return false
  }
}

/** The list, only when it is the live session's (`session`) and parses; otherwise undefined. */
export function readMainMcpServers(home: string, session: string): McpServerEntryT[] | undefined {
  const f = readJsonFile<{ v?: unknown; session?: unknown; servers?: unknown }>(join(home, MAIN_MCP_SERVERS_FILE))
  if (f?.v !== 1 || f.session !== session) return undefined
  const parsed = McpServerList.safeParse(f.servers)
  return parsed.success ? parsed.data : undefined
}

/**
 * Decides what the bridge sends on each poll: the list when it changed or the beat is due, an empty one once when Main's session is
 * gone (so the app stops showing tools that are not there), and nothing otherwise.
 */
export class McpServersSender {
  private sent: string | undefined
  private sentAt = 0
  constructor(private readonly home: string) {}

  /** `session` is the live SDK Main's session id (undefined: none live). Returns the list to send, or undefined for no frame. */
  poll(session: string | undefined, now: number): McpServerEntryT[] | undefined {
    const list = session ? readMainMcpServers(this.home, session) : undefined
    if (!list) {
      if (this.sent === undefined || this.sent === '[]') return undefined
      return this.remember([], now)
    }
    const key = JSON.stringify(list)
    if (key === this.sent && now - this.sentAt < MCP_SERVERS_HEARTBEAT_MS) return undefined
    return this.remember(list, now)
  }

  /** A new relay connection: the next poll sends again. */
  reset() {
    this.sent = undefined
  }

  private remember(list: McpServerEntryT[], now: number) {
    this.sent = JSON.stringify(list)
    this.sentAt = now
    return list
  }
}
