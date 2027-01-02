// The owner's line for a link that lets a device send to Talos, made or revoked over the bridge's socket. One made in Settings is
// his own press and needs none. The name is the caller's text: one short line, with no double quote of its own.
import { type BridgeContext, postSystemNotice } from '../context.ts'
import { oneLine } from '../owner-words.ts'

/** kv: the name of a link made here, so its revoke can say it; and that a revoke was told, as the server answers a second one alike. */
const NAME = (id: string) => `share_link_name:${id}`
const GONE = (id: string) => `share_link_gone:${id}`

/** The link is made or gone whatever happens here: a line that fails is logged and nothing else. */
function tell(ctx: BridgeContext, line: () => string | undefined): void {
  const failed = (e: unknown) => ctx.log.warn('share link notice not posted', { error: (e as Error).message })
  try {
    const text = line()
    if (text) void postSystemNotice(ctx, text, { throwIfUnsent: true }).catch(failed)
  } catch (e) {
    failed(e)
  }
}

export function noteShareMade(ctx: BridgeContext, id: string, label: string): void {
  tell(ctx, () => {
    const name = oneLine(label.replaceAll('"', "'"), 40)
    ctx.store.kvSet(NAME(id), name)
    return `A link that lets a device send to Talos was made: "${name}". If that wasn't you, revoke it in Settings, under Share from other apps.`
  })
}

export function noteShareRevoked(ctx: BridgeContext, id: string): void {
  tell(ctx, () => {
    if (ctx.store.kvGet(GONE(id)) !== undefined) return undefined
    ctx.store.kvSet(GONE(id), '1')
    const name = ctx.store.kvGet(NAME(id))
    return name
      ? `The link "${name}" that let a device send to Talos was revoked.`
      : 'A link that let a device send to Talos was revoked.'
  })
}
