// Which cards this device still needs. Both places that drop cards ask here: a `catchup.reset` (socket-frames-catchup.ts)
// and the saved render cache (socket-state.ts).
import { type CardT, cardExpiryMs, type MessageT } from '@talos-app/protocol'

/** Facts this device notes on a card. They never come from the relay (a parsed card has no such keys) and are not signed. */
type NotedCard = CardT & {
  /** The relay seq of the card's `card.create`; when this device did not see that frame, of the first `card.update` it saw. */
  seq?: number
  /** `expired` was worked out here from the clock; the frame that says how the card ended may still come. */
  expiry_guessed?: true
}

export const cardSeqOf = (c: CardT): number | undefined => (c as NotedCard).seq

export const withCardSeq = (c: CardT, seq: number | undefined): CardT =>
  seq === undefined ? c : ({ ...c, seq } as NotedCard)

/** A card past its time that no frame has closed yet. The next `card.update` that sets its state clears the note. */
export const guessExpired = (c: CardT): CardT => ({ ...c, state: 'expired', expiry_guessed: true }) as NotedCard

/** Whether how this card ended is only this device's guess: the frame that says it may still come. */
export const expiryGuessed = (c: CardT): boolean => (c as NotedCard).expiry_guessed === true

export const withoutGuess = (c: CardT): CardT => {
  const { expiry_guessed: _gone, ...rest } = c as NotedCard
  return rest
}

/** When the card ended, as Home's "Done today" counts it: its result, else the Mac taking the decision, else the owner's tap. */
export const finishedAt = (c: CardT): string =>
  c.result?.at ?? c.resolution?.taken_at ?? c.resolution?.at ?? c.created_at

/**
 * True while a later frame may still change the card. `card.update` only changes a card that is held and its create is not
 * replayed, so a card dropped now would lose that answer. An approved card is owed a result; one the owner killed or sent
 * back is not. A `resolved` card with no decision on it is not known to be over, so it counts as open.
 */
export function mayStillChange(c: CardT): boolean {
  if (c.state === 'pending' || (c as NotedCard).expiry_guessed) return true
  return c.state === 'resolved' && (c.resolution === undefined || c.resolution.action === 'primary')
}

/** Two days covers "today" in any time zone. */
export const RECENT_MS = 48 * 60 * 60 * 1000

const finishedMs = (c: CardT): number => {
  const t = Date.parse(finishedAt(c))
  return Number.isFinite(t) ? t : 0
}

/**
 * When a screen stops reading the card. A tap that came too late leaves no time on the card. It closed at the latest at its
 * expiry, so that counts (up to a week longer than needed); counted from its creation, an older card would be gone before the bell could say that nothing was done.
 */
const endedMs = (c: CardT): number => {
  if (c.reason !== 'mac_offline_too_long' || c.result || c.resolution) return finishedMs(c)
  const expiry = cardExpiryMs(c)
  return Number.isFinite(expiry) ? Math.max(expiry, finishedMs(c)) : finishedMs(c)
}

type Shown = {
  messages: Readonly<Record<string, readonly MessageT[]>>
  inbox: ReadonlyArray<{ card_id?: string | undefined }>
}

/** Says of a finished card whether a screen still reads it: Home's "Done today", an inbox item, or its own row in a thread. */
function stillShown({ messages, inbox }: Shown, nowMs: number): (c: CardT) => boolean {
  const linked = new Set<string>()
  for (const i of inbox) if (i.card_id) linked.add(i.card_id)
  for (const rows of Object.values(messages)) for (const m of rows) if (m.card_id) linked.add(m.card_id)
  return (c) => linked.has(c.id) || nowMs - endedMs(c) < RECENT_MS
}

/**
 * The cards left after the relay swept everything below `minSeq`. `shown` holds the rows that survive the sweep. A card with
 * no known seq (an older cache) stays, and so does every card when the floor is below them (a restored relay).
 */
export function cardsAfterReset(cards: readonly CardT[], minSeq: number, shown: Shown, nowMs: number): CardT[] {
  const isShown = stillShown(shown, nowMs)
  return cards.filter((c) => (cardSeqOf(c) ?? minSeq) >= minSeq || mayStillChange(c) || isShown(c))
}

/**
 * The cards to save: every pending card, every card a screen still reads, and per thread the newest `limit` that wait for
 * their last word plus the newest `limit` finished ones. The two are counted apart, so finished cards never push out an
 * approved one, and an agent that never reports results cannot grow the cache for good.
 * A finished card left out is gone from this device; at most its history row comes back, when the owner scrolls to it.
 */
export function cardsToSave(cards: readonly CardT[], shown: Shown, nowMs: number, limit: number): CardT[] {
  const isShown = stillShown(shown, nowMs)
  const kept = new Set<CardT>()
  const waiting = new Map<string, CardT[]>()
  const finished = new Map<string, CardT[]>()
  for (const c of cards) {
    if (c.state === 'pending' || isShown(c)) {
      kept.add(c)
      continue
    }
    const group = mayStillChange(c) ? waiting : finished
    const list = group.get(c.thread_id)
    if (list) list.push(c)
    else group.set(c.thread_id, [c])
  }
  for (const list of [...waiting.values(), ...finished.values()])
    for (const c of list.sort((a, b) => finishedMs(b) - finishedMs(a)).slice(0, limit)) kept.add(c)
  return cards.filter((c) => kept.has(c))
}
