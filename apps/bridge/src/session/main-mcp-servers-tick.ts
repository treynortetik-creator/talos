// The bridge's poll of SDK Main's tool servers (the file the host writes, main-mcp-servers.ts) into `session.mcp_servers` frames.
// Kept apart from the file module so the supervisor, which only writes the file, does not load the bridge's frame code.
import { MCP_SERVERS_FEATURE } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { sessionMcpServersFrame } from '../frames-out.ts'
import { McpServersSender } from './main-mcp-servers.ts'

const senders = new WeakMap<BridgeContext, { sender: McpServersSender; features: readonly string[] }>()

/**
 * One poll of the bridge: sends SDK Main's tool servers to the apps, but only to a relay whose last `ready` listed `mcp-servers/1`
 * (`relayFeatures`; an older relay answers the frame bad_frame). A new `ready` (a new features array) sends the list again.
 */
export function mcpServersTick(
  ctx: BridgeContext,
  session: string | undefined,
  now: number,
  relayFeatures: readonly string[],
): void {
  if (!ctx.env.mainSdk || !relayFeatures.includes(MCP_SERVERS_FEATURE)) return
  let mine = senders.get(ctx)
  if (!mine) {
    mine = { sender: new McpServersSender(ctx.paths.home), features: relayFeatures }
    senders.set(ctx, mine)
  }
  if (mine.features !== relayFeatures) {
    mine.features = relayFeatures
    mine.sender.reset()
  }
  const servers = mine.sender.poll(session, now)
  if (servers) ctx.transport.sendEphemeral(sessionMcpServersFrame(now, servers))
}
