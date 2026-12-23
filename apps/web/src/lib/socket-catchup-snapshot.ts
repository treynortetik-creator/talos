// A long absence: the relay sends one `catchup.snapshot` (the newest state) instead of every missed frame, and the timeline
// loads older rows behind it.

import { type CardT, cardExpiryMs, type FrameOf } from '@talos-app/protocol'
import { cardsAfterReset, guessExpired } from './cardCache.ts'
import { type PlacedMessage, placePage, placeSeqOf } from './historyPlace.ts'
import { isoMs } from './lastUsed.ts'
import type { FrameContext } from './socket-frames-context.ts'

/**
 * A held card the relay lists neither as waiting nor as settled has ended, and nothing will say how: it must not stay
 * answerable. Past its own time it expired; before it, someone decided it (another device, a notification) and the Mac has
 * not reported yet, which is what `resolved` without a decision means everywhere else.
 */
const ended = (c: CardT, relayNow: number): CardT =>
  cardExpiryMs(c) <= relayNow ? guessExpired(c) : { ...c, state: 'resolved' }

/** The relay's copy of a card names only the reasons this device missed. One heard before stays, as after a bare `expired` (onCardUpdate). */
const withKnownReason = (card: CardT, held: CardT | undefined): CardT => {
  if (card.state !== 'expired' || card.reason) return card
  if (held?.state === 'superseded') return { ...card, state: 'superseded' }
  return held?.reason ? { ...card, reason: held.reason } : card
}

export function onCatchupSnapshot(ctx: FrameContext, frame: FrameOf<'catchup.snapshot'>): void {
  const { set, upsertMessage, upsertCard, patchMessage, lostIds } = ctx
  const moved = new Set<string>(frame.threads)
  const waiting = new Set(ctx.getOutbox().map((e) => e.clientMsgId))
  ctx.bumpResetGen() // a history page asked for before this belongs to rows that are gone
  ctx.dropHeldSeq()
  ctx.batch(() => {
    set((s) => ({
      // Only a thread that moved has a gap behind its newest rows. What was held of it goes, or scrolling back would start
      // above the gap and never fill it. The others are complete and stay, also when the Mac is away.
      messages: Object.fromEntries(
        Object.entries(s.messages).map(([t, list]) => [
          t,
          moved.has(t)
            ? list.flatMap((m) => {
                // The relay gave up on it: the only copy of the owner's text. It keeps its place but not its number, which
                // would read as "loaded from here on".
                if (m.receipt === 'not_delivered') {
                  const { seq: _seq, ...rest } = m
                  const placeSeq = placeSeqOf(m)
                  return [placeSeq === undefined ? m : ({ ...rest, placeSeq } as PlacedMessage)]
                }
                if (placeSeqOf(m) !== undefined) return []
                // Taken by the relay but never numbered here: it comes back with its page. One still to be sent stays.
                return m.author === 'owner' && m.receipt !== undefined && !waiting.has(m.id) ? [] : [m]
              })
            : list,
        ]),
      ),
      windowCuts: { ...s.windowCuts, ...Object.fromEntries(frame.threads.map((t) => [t, frame.to_seq])) },
      lastSeq: frame.to_seq,
      // After a reset: rows this device never got may lie before the oldest one here (lastUsed.ts).
      ...(s.missedBefore === null
        ? { missedBefore: frame.messages.reduce((at, m) => Math.min(at, isoMs(m.created_at) || at), ctx.now()) }
        : {}),
    }))
    ctx.awaitCatchup(false)
    for (const t of moved)
      for (const m of placePage(frame.messages.filter((x) => x.thread_id === t))) {
        upsertMessage(m)
        // `ready.unread` counts it already; remembered, so a read mark from another device that stops below it is right.
        if (m.author !== 'owner' || m.via === 'share') ctx.noteUnreadSeq(m.thread_id, m.seq)
      }
    const known = new Set([...frame.pending, ...frame.cards.map((c) => c.id)])
    const held = new Map(ctx.store.getState().cards.map((c) => [c.id, c]))
    set((s) => {
      const relayNow = ctx.now() + (s.clockOffset ?? 0)
      const cards = s.cards.map((c) => (c.state === 'pending' && !known.has(c.id) ? ended(c, relayNow) : c))
      // Finished cards go only with rows that went, and only when scrolling back brings a row for them. Nothing asks again for
      // the rows of a thread that did not move, and a permission card has no row anywhere (hub-history.ts `eventMessage`).
      const swept = cards.filter((c) => moved.has(c.thread_id) && c.kind !== 'permission')
      const left = new Set(cardsAfterReset(swept, frame.to_seq + 1, s, ctx.now()))
      const gone = new Set(swept.filter((c) => !left.has(c)))
      return {
        cards: cards.filter((c) => !gone.has(c)),
        appStates: {
          ...s.appStates,
          ...Object.fromEntries(frame.app_states.map(({ view_id, ...how }) => [view_id, how])),
        },
      }
    })
    for (const card of frame.cards) upsertCard(withKnownReason(card, held.get(card.id)))
    for (const r of frame.receipts) {
      if (r.state === 'not_delivered') lostIds.add(r.message_id)
      patchMessage(r.message_id, (m) => ({ ...m, receipt: r.state, ...(r.undo ? { undo: r.undo } : {}) }))
    }
  })
  // Inbox items are not in the snapshot: both lists are asked for again.
  void ctx.refreshUnlisted('new')
}
