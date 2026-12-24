// What Home's row menu does about snoozing: until when, keeping it, saying it, and bringing a row back early.
import { type TalosClient, useTalos, useTalosClient } from '../../lib/client.ts'
import { awaitsOwner } from '../cards/logic.ts'
import { snoozeWhen, untilWords } from '../inbox/snoozeTimes.ts'
import { clearUndoFor, offerSnoozeUndo, offerUndo } from '../inbox/undo.tsx'
import type { HomeRow } from './groups.ts'
import { cardBackAt, cardSnoozeEnd, SNOOZE_MS, setSnooze } from './snooze.ts'

/** Ends a snooze early, wherever its row is drawn. */
export function bringRowBack(client: Pick<TalosClient, 'updateInbox'>, row: HomeRow): void {
  // only while it is still snoozed: one finished elsewhere meanwhile stays finished
  if (row.kind === 'snoozed') void client.updateInbox(row.item.id, { state: 'new', ifState: 'snoozed' })
  else setSnooze(row.id, undefined)
  clearUndoFor(row.id)
}

/** When a snoozed row comes back, in words. */
export const backWordsAt = (until: number, now: number, timeZone: string): string =>
  until > now ? `Back ${snoozeWhen(until, now, timeZone)}` : 'Coming back now'

export function useRowSnooze({
  now,
  relayNow,
  localSnoozed,
}: {
  now: number
  relayNow: number
  localSnoozed: ReadonlyMap<string, number>
}) {
  const client = useTalosClient()
  const cards = useTalos((s) => s.cards)
  const config = useTalos((s) => s.config)
  const timeZone = config?.timezone ?? 'UTC'

  // When a snooze made at `at` ends, or null when the row can't be snoozed. `picked` is the time the owner chose, an hour
  // from then when only asking whether it can be. Snooze only holds back a card
  // that still waits on the owner, and brings it back before it expires, whatever was chosen. The card is read live: it
  // can be decided, or run out, while its menu is open.
  const snoozeEnd = (row: HomeRow, at: number, picked?: number): number | null => {
    if (row.kind === 'card') {
      const card = cards.find((c) => c.id === row.id)
      const relayAt = relayNow - now + at
      return card !== undefined && awaitsOwner(card, relayAt) ? cardSnoozeEnd(card, at, relayAt, picked) : null
    }
    return picked ?? at + SNOOZE_MS
  }

  /** `title` is what the row is called in the message that offers Undo. */
  const snooze = (row: HomeRow, title: string, picked: number) => {
    const at = Date.now()
    const until = snoozeEnd(row, at, picked)
    if (until === null) return
    const words = untilWords(until, at, timeZone)
    const before = localSnoozed.get(row.id)
    // nothing waited yet: the snooze holds back no question at all
    const wait = row.kind === 'thread' ? (row.wait ?? '') : undefined
    if (row.kind === 'snoozed') {
      // An inbox item: the relay keeps its snooze (it refuses one without a time) and tells every device.
      void client.updateInbox(row.item.id, { state: 'snoozed', snoozeUntil: new Date(until).toISOString() })
      offerUndo(row.item, 'snoozed', words)
    } else {
      setSnooze(row.id, until, wait)
      offerSnoozeUndo({ id: row.id, title, until: words, undo: () => setSnooze(row.id, before, wait) })
    }
  }

  /** When a snoozed row comes back; undefined for a row that is not snoozed. */
  const backAt = (row: HomeRow): number | undefined => {
    if (row.kind === 'snoozed') return row.item.snooze_until ? Date.parse(row.item.snooze_until) : undefined
    if (row.kind === 'card') return cardBackAt(localSnoozed, row.card, now, relayNow)
    const until = localSnoozed.get(row.id)
    return until !== undefined && until > now ? until : undefined
  }

  const backWords = (row: HomeRow): string | undefined => {
    const until = backAt(row)
    if (until === undefined) return undefined
    return backWordsAt(until, now, timeZone)
  }

  const bringBack = (row: HomeRow) => bringRowBack(client, row)

  return { snoozeEnd, snooze, backAt, backWords, bringBack }
}
