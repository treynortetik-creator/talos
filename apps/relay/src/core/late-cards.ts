// "Needs you" for a card the Mac made while it could not reach the relay. After an outage the Mac sends its waiting frames in
// order, whatever their age, so a card can arrive already over: it ran out, or its closing `card.update` is right behind it.
//
//  * A card past the relay's own expiry gets no push.
//  * A card made before the Mac's current link came up, or more than LATE_CARD_MS ago, waits for one `ping` to come back. The Mac
//    answers in order, so its `pong` lands after everything it had waiting; the card rings then if it is still open.
//  * A card that is still open always rings: with no `pong` within HOLD_MS (the link dropped again, a busy Mac) it rings anyway,
//    and a relay that stops meanwhile leaves the push owed, which the card reminder sends after the restart.
//  * Every other card rings at once.
import { type CardT, newUlid } from '@talos-app/protocol'
import { clearNeedsYouOwed, markNeedsYouHeld } from './card-reminder.ts'
import { errName, type HubTimers } from './hub-helpers.ts'
import type { BridgeConn, HubDeps } from './hub-types.ts'
import { mkFrame } from './util.ts'

/** Older than this on arrival is late. The Mac's clock offset is only measured from 5 s up, so less than that says nothing. */
export const LATE_CARD_MS = 5_000
/** How long a late card waits for the Mac's `pong`. Shorter than the first look at an owed push (card-reminder.ts). */
export const HOLD_MS = 15_000

export class LateCards {
  private held = new Map<string, { cardId: string; ring: () => void; timer: unknown }>()

  constructor(
    private d: Pick<HubDeps, 'store' | 'clock' | 'log'>,
    private timers: HubTimers,
    private hub: () => { bridge: BridgeConn | null; stopped: boolean },
  ) {}

  /** A new card is stored: `ring` (its "Needs you" push) runs now, later, or not at all. */
  onCard(card: CardT, ring: () => void): void {
    if (!this.open(card.id)) return
    const { bridge: b, stopped } = this.hub()
    // with no Mac on the socket (a card posted over HTTP) nothing is queued behind it and there is nobody to ask
    if (!b?.authed || !this.late(card, b.since)) {
      ring()
      return
    }
    markNeedsYouHeld(this.d.store, card.id, this.d.clock.now())
    if (stopped) return // no timer may outlive the hub: the push stays owed
    const nonce = newUlid().slice(-12)
    this.held.set(nonce, { cardId: card.id, ring, timer: this.timers.later(() => this.release(nonce), HOLD_MS) })
    b.conn.send(JSON.stringify(mkFrame(this.d.clock, 'ping', { nonce })))
  }

  /** The Mac answered a `ping`: everything it sent before the answer has been handled. */
  onPong(nonce: string): void {
    this.release(nonce)
  }

  private release(nonce: string): void {
    const h = this.held.get(nonce)
    if (!h) return // a keep-alive's pong, or one that came after the wait ended
    this.held.delete(nonce)
    this.timers.cancel(h.timer)
    try {
      clearNeedsYouOwed(this.d.store, h.cardId)
    } catch (e) {
      // a full disk, in a timer: the push still rings, the mark stays owed (the card reminder looks at it again) and nothing is lost
      this.d.log.error({ err: errName(e) }, 'late card: owed mark not cleared')
    }
    if (this.open(h.cardId)) h.ring()
  }

  private open(id: string): boolean {
    const { store, clock } = this.d
    return store.getCard(id)?.state === 'pending' && (store.cardExpiresAt(id) ?? 0) > clock.now()
  }

  private late(card: CardT, linkUpAt: number): boolean {
    const made = Date.parse(card.created_at) + this.d.store.macClockSkew()
    return made < Math.max(linkUpAt, this.d.clock.now() - LATE_CARD_MS)
  }
}
