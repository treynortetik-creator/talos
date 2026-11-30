// A sign-in card's Send carries Claude's sign-in code inside the signed `card.resolve`. The relay keeps that frame to send it to
// the computer. Once the computer has taken it, the code is dropped from the stored copy; the event itself stays, so a device
// that was away still learns the card was answered, and a refusal sent afterwards can still put the card back.
import { dialogOf } from '@talos-app/protocol'
import type { Store } from './store.ts'

export function dropSignInCode(store: Store, frameId: string): void {
  const stored = store.getEventByFrameId(frameId)
  if (!stored) return
  const { _thread, ...frame } = stored
  if (frame.type !== 'card.resolve' || !('edited' in frame)) return
  const card = store.getCard(String((frame as { card_id?: unknown }).card_id))
  if (!card || dialogOf(card)?.signin_url === undefined) return
  const { edited: _code, ...rest } = frame as typeof frame & { edited?: unknown }
  store.rewriteEvent(rest as typeof frame)
}
