import type { TalosClient } from '../../lib/client.ts'
import { snoozeWhen } from '../inbox/snoozeTimes.ts'
import { clearUndoFor } from '../inbox/undo.tsx'
import type { HomeRow } from './groups.ts'
import { setSnooze } from './snooze.ts'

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
