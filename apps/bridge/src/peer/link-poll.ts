// The bridge's peer poll: pick up a finished one-paste link first, then tell the owner what changed (peer/changes.ts).
import type { BridgeContext } from '../context.ts'
import { notePeerChanges } from './changes.ts'
import { collectPeerLinks } from './link-collect.ts'
import { noteListTrouble } from './list-trouble.ts'

export async function notePeers(ctx: BridgeContext): Promise<number> {
  await noteListTrouble(ctx)
  await collectPeerLinks(ctx)
  const posted = await notePeerChanges(ctx)
  if (ctx.mode === 'live' && !ctx.worker) await ctx.peers?.announceRemoved()
  return posted
}
