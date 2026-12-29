// The tool servers an SDK Main reports (the SDK's `mcpServerStatus()`), for the session panel's Tools tab. Main's host writes
// the list, the bridge checks it and sends it as `session.mcp_servers` (never stored; the relay holds the last one in memory while the Mac is connected), and the app draws it. A tmux
// Main has no such list: its tools come from the mod's inventory (`session.inventory.mcp_servers`), which is unchanged.
import { z } from 'zod'
import { frame } from './frame-base.ts'
import { IsoTs } from './ids.ts'

/** The relay passes `session.mcp_servers` on. The bridge sends none without it (an older relay answers bad_frame). */
export const MCP_SERVERS_FEATURE = 'mcp-servers/1'
/** An unchanged list is sent again this often, so an app that connected later (or a relay that restarted) is filled in. */
export const MCP_SERVERS_HEARTBEAT_MS = 20_000
/** The settings page where the owner's Claude account connectors are managed. Talos cannot add one itself. */
export const CLAUDE_ACCOUNT_CONNECTORS_URL = 'https://claude.ai/settings/connectors'

export const McpServerState = z.enum(['connected', 'failed', 'needs-auth', 'pending', 'disabled'])
export type McpServerStateT = z.infer<typeof McpServerState>

export const McpServerEntry = z.strictObject({
  name: z.string().min(1).max(120),
  status: McpServerState,
  /** The SDK's configuration scope: user, project, local, claudeai, ... Absent on a CLI that does not say. */
  scope: z.string().max(40).optional(),
  /** Known only while connected. */
  tools: z.number().int().nonnegative().optional(),
})
export type McpServerEntryT = z.infer<typeof McpServerEntry>

export const McpServerList = z.array(McpServerEntry).max(100)

export const SessionMcpServersFrame = frame('session.mcp_servers', { servers: McpServerList, at: IsoTs })

const WORDS: Record<McpServerStateT, string> = {
  connected: 'Connected',
  'needs-auth': 'Needs sign-in',
  failed: 'Failed',
  disabled: 'Off',
  pending: 'Starting',
}
/** The status in plain words, as the Tools tab shows it. */
export const mcpStatusWords = (s: McpServerStateT): string => WORDS[s]

/** A connector of the owner's Claude account (the SDK's scope `claudeai`): it is added and removed on claude.ai, never here. */
export const isClaudeAccountServer = (s: Partial<McpServerEntryT>): boolean =>
  s.scope === 'claudeai' || s.scope === 'claude.ai'

/** What the SDK's status says, cut to what travels: an unknown status word is read as not connected, never dropped. */
export function mcpServersFromSdk(raw: unknown): McpServerEntryT[] {
  if (!Array.isArray(raw)) return []
  const out: McpServerEntryT[] = []
  for (const r of raw) {
    if (typeof r !== 'object' || r === null) continue
    const o = r as { name?: unknown; status?: unknown; scope?: unknown; tools?: unknown }
    if (typeof o.name !== 'string' || o.name.length === 0 || o.name.length > 120) continue
    const status = McpServerState.safeParse(o.status)
    out.push({
      name: o.name,
      status: status.success ? status.data : 'failed',
      ...(typeof o.scope === 'string' && o.scope.length > 0 && o.scope.length <= 40 ? { scope: o.scope } : {}),
      ...(Array.isArray(o.tools) ? { tools: o.tools.length } : {}),
    })
    if (out.length >= 100) break
  }
  return out
}
