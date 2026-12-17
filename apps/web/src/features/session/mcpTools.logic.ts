// What the session panel's Tools tab draws for an SDK Main: the SDK's own server list in two groups. The grouping idea (sort servers
// by what the owner can do with each: signed in, needs a sign-in, other) follows T3 Code's classifyMcpServerGroup (MIT, see
// THIRD_PARTY_NOTICES.md); the groups here are Talos's own: the servers of this Mac, and the connectors of the Claude account.
import { isClaudeAccountServer, type McpServerEntryT, mcpStatusWords, WORKER_MCP_APP } from '@talos-app/protocol'

/** Talos's own server: shown so a failure is seen, but never given a switch (#1703). */
export const isOwnTalosServer = (s: McpServerEntryT): boolean => s.name === WORKER_MCP_APP

export type McpToolsGroups = { own: McpServerEntryT[]; account: McpServerEntryT[] }

/** The servers of this Mac first (sign-in needed first, then by name), the Claude account's connectors apart. */
export function groupMcpServers(servers: readonly McpServerEntryT[]): McpToolsGroups {
  const rank = (s: McpServerEntryT) => (s.status === 'needs-auth' ? 0 : 1)
  const byName = (a: McpServerEntryT, b: McpServerEntryT) => rank(a) - rank(b) || a.name.localeCompare(b.name)
  return {
    own: servers.filter((s) => !isClaudeAccountServer(s)).sort(byName),
    account: servers.filter(isClaudeAccountServer).sort((a, b) => a.name.localeCompare(b.name)),
  }
}

/** "3 actions" for a connected server that said how many; nothing when the count is not known. */
export const toolCountWords = (s: McpServerEntryT): string | null =>
  s.tools === undefined ? null : `${s.tools} ${s.tools === 1 ? 'action' : 'actions'}`

export const MCP_TOOLS_TEXT = {
  none: 'No tools listed.',
  ownTitle: 'Your tools',
  accountTitle: 'From your Claude account',
  accountNote: 'These are added and removed on claude.ai.',
  signIn: 'Sign in',
  connectOnClaude: 'Connect on claude.ai',
  ownNote: "Talos's own tools · always on",
  ownNoteHidden: "It can't be turned off.",
  switchLabel: (name: string) => `${name} on or off`,
} as const

export { mcpStatusWords }
