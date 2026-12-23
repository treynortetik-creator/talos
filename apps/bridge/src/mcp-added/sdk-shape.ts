// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts (claudeUserMcpServers, claudeHttpMcpServer), commit 9abb7287 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
// The added tools as the SDK's `mcpServers` option (and `setMcpServers()`) takes them. A tool is never named talos-app: Talos's own server
// is the one in Main's list and no added tool can replace it.
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk'
import { type McpAddedServerT, WORKER_MCP_APP } from '@talos-app/protocol'

export function toSdkMcpServers(servers: readonly McpAddedServerT[]): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {}
  for (const s of servers) {
    if (s.name === WORKER_MCP_APP) continue
    if (s.type === 'stdio') {
      out[s.name] = {
        type: 'stdio',
        command: s.command,
        args: [...s.args],
        ...(hasKeys(s.env) ? { env: { ...s.env } } : {}),
      }
      continue
    }
    // The CLI reads a pre-registered OAuth client and a fixed redirect port from `oauth` (`claude mcp add --client-id` and
    // `--callback-port` write the same shape), though the SDK's config type does not list it yet. The client secret is NOT put here: the
    // CLI ignores it in this shape and takes one only from its own credential store (supervisor/main-mcp-client-secret.ts puts it there),
    // and this shape is also written to files, a thread's mcp.json among them.
    out[s.name] = {
      type: 'http',
      url: s.url,
      ...(hasKeys(s.headers) ? { headers: { ...s.headers } } : {}),
      ...(s.oauth
        ? {
            oauth: {
              ...(s.oauth.client_id ? { clientId: s.oauth.client_id } : {}),
              ...(s.oauth.callback_port ? { callbackPort: s.oauth.callback_port } : {}),
            },
          }
        : {}),
    } as McpServerConfig
  }
  return out
}

const hasKeys = (r: Record<string, string>) => Object.keys(r).length > 0
