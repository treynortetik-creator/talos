// The socket McpAddedClient: one signed `mcp_added.request`, the answer routed back by `request_id` (askRead in socket-requests.ts).
// A refusal from the relay or the Mac is an `error{ref}` and rejects with `TalosClientError`, so a change that did not reach the Mac is
// never shown as made. The relay carries the answer and could write anything into it, so it is checked against the schema, and an
// add must come back with the tool in the list.
import { MCP_ADDED_WORDING, McpAddedResultFrame, type McpAddedServerT, newUlid } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { McpAddedAnswer, McpAddedClient } from './v2Client.ts'

export type SocketMcpAddedDeps = {
  /** Signs and sends `frame`, resolves with the `mcp_added.result` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
}

export function toMcpAddedAnswer(f: Record<string, unknown>): McpAddedAnswer {
  const p = McpAddedResultFrame.safeParse(f)
  if (!p.success) throw new TalosClientError('bad_frame', MCP_ADDED_WORDING.saveFailed)
  const { servers, candidates, left_out, error, ok } = p.data
  return {
    servers,
    ...(candidates ? { candidates } : {}),
    ...(left_out !== undefined ? { leftOut: left_out } : {}),
    // a refusal always carries words: an answer that says not-ok without any is still not shown as fine
    ...(!ok || error ? { error: error ?? MCP_ADDED_WORDING.saveFailed } : {}),
  }
}

export function createSocketMcpAdded(d: SocketMcpAddedDeps): McpAddedClient {
  const ask = async (body: Record<string, unknown>) =>
    toMcpAddedAnswer(await d.ask({ type: 'mcp_added.request', request_id: newUlid(), ...body }))
  return {
    list: () => ask({ op: 'list' }),
    candidates: () => ask({ op: 'candidates' }),
    remove: async (name) => {
      const a = await ask({ op: 'remove', name })
      if (!a.error && a.servers.some((s) => s.name === name))
        throw new TalosClientError('bad_frame', MCP_ADDED_WORDING.saveFailed)
      return a
    },
    importTool: async (name, values, clientSecret) => {
      const a = await ask({
        op: 'import',
        name,
        ...(values && Object.keys(values).length > 0 ? { values } : {}),
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      })
      if (!a.error && !a.servers.some((s) => s.name === name))
        throw new TalosClientError('bad_frame', MCP_ADDED_WORDING.saveFailed)
      return a
    },
    add: async (server: McpAddedServerT) => {
      const a = await ask({ op: 'add', server })
      if (!a.error && !a.servers.some((s) => s.name === server.name))
        throw new TalosClientError('bad_frame', MCP_ADDED_WORDING.saveFailed)
      return a
    },
  }
}
