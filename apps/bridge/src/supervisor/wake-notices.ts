// Hints on the supervisor's private stdio connection. The queue and the files still carry the work.
// A lost hint (including during a bridge restart) leaves the ordinary watches and polls in charge.
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { ThreadId } from '@talos-app/protocol'
import { z } from 'zod'
import type { BridgeContext } from '../context.ts'

const WAKE = 'notifications/talos/wake'
const REPLY = 'notifications/talos/reply_changed'

export function bridgeNotices(server: Server, ctx: BridgeContext) {
  let pending = false
  ctx.wakeSupervisor = () => {
    if (pending) return
    pending = true
    setImmediate(() => {
      pending = false
      void server.notification({ method: WAKE } as never).catch(() => {})
    })
  }
  server.setNotificationHandler(
    z.object({ method: z.literal(REPLY), params: z.object({ owner: z.union([z.literal(''), ThreadId]) }) }),
    ({ params }) => {
      if (!ctx.closing) ctx.session.replyChanged(params.owner)
    },
  )
}

export function supervisorNotices(client: Client, wake: () => void) {
  client.setNotificationHandler(z.object({ method: z.literal(WAKE) }), wake)
  return (owner: string) => {
    void client.notification({ method: REPLY, params: { owner } } as never).catch(() => {})
  }
}
