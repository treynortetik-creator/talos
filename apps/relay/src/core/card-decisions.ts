// Which card an owner frame decides, and whether the owner has decided that card again since.
import { NATIVE_ACT_TYPE } from '@talos-app/protocol'
import type { Store } from './store.ts'

/** The card a `native.act` body approves, or undefined for a reply or a body this build cannot read. */
export function approvedCard(body: unknown): string | undefined {
  try {
    const b = JSON.parse(String(body)) as { a?: unknown; card_id?: unknown }
    return b.a === 'approve' && typeof b.card_id === 'string' ? b.card_id : undefined
  } catch {
    return undefined
  }
}

/** The card an owner frame decides (a `card.resolve`, or an Approve tapped on a notification), if it decides one. */
export function decidedCard(type: unknown, f: Record<string, unknown>): string | undefined {
  const id = type === 'card.resolve' ? f.card_id : type === NATIVE_ACT_TYPE ? approvedCard(f.body) : undefined
  return typeof id === 'string' ? id : undefined
}

/**
 * True when the relay took a newer decision on the card this stored frame decides. It takes one only while the card is pending,
 * so this frame was undone before the newer one came, and the card's state now belongs to the newer one: a late refusal or the
 * loss of this frame must not reopen the card. Reopened, it would take a third decision behind the one already on its way.
 * Read from the stored events, not the outbox: a newer decision the Mac has taken has left the outbox but still counts.
 */
export function decidedAgainSince(store: Store, frame: Record<string, unknown>): boolean {
  const cardId = decidedCard(frame.type, frame)
  if (!cardId) return false
  const newer = store.db
    .prepare(
      `select frame_id from core_events where type in ('card.resolve', ?)
       and seq > (select seq from core_events where frame_id = ?) order by seq desc`,
    )
    .all(NATIVE_ACT_TYPE, String(frame.id)) as Array<{ frame_id: string }>
  return newer.some((r) => {
    try {
      const f = store.getEventByFrameId(r.frame_id)
      return f !== null && decidedCard(f.type, f) === cardId
    } catch {
      return false // a frame that no longer opens can neither reach the Mac nor be reported, so it holds no card
    }
  })
}
