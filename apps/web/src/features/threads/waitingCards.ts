// Which cards of a thread wait for the owner, and which of them comes next once one is answered (Timeline.tsx, #1769).
import type { CardT } from '@talos-app/protocol'
import { useMemo } from 'react'
import { needsOwnerNow } from '../cards/logic.ts'
import { scrolledSinceClick } from './ownerScroll.ts'

type RowIds = { card?: { id: string }; message?: { card_id?: string | undefined } }

/** The ids of the cards that wait, in the order they stand in the thread, as one string: it changes only when they do. */
export function useWaitingKey(rows: readonly RowIds[], cards: readonly CardT[], now: number): string {
  // biome-ignore lint/correctness/useExhaustiveDependencies: like the rows, not worked out again on every tick
  return useMemo(() => {
    const waits = new Set(cards.filter((c) => needsOwnerNow(c, now)).map((c) => c.id))
    return rows
      .flatMap((r) => r.card?.id ?? r.message?.card_id ?? [])
      .filter((id) => waits.has(id))
      .join(' ')
  }, [rows])
}

const ids = (key: string) => key.split(' ').filter(Boolean)

/** The cards that no longer wait, and the one to look at now: the next below the first of them, else the nearest above. */
export function answeredCards(before: string, now: string): { gone: string[]; next: string | undefined } {
  const was = ids(before)
  const left = new Set(ids(now))
  const gone = was.filter((id) => !left.has(id))
  const at = was.indexOf(gone[0] ?? '')
  const next =
    was.slice(at + 1).find((id) => left.has(id)) ?? was.slice(0, Math.max(0, at)).findLast((id) => left.has(id))
  return { gone, next }
}

const rowOf = (id: string) => document.getElementById(`card-${id}`)

/** Whether one of these cards was answered on this screen, not on another device. */
const answeredHere = (gone: string[]): boolean => gone.some((id) => rowOf(id)?.dataset.answering)

/** The last waiting card was answered on this screen, and the owner has not scrolled since the tap. */
export const answeredLast = (gone: string[], next: string | undefined): boolean =>
  !next && !scrolledSinceClick() && answeredHere(gone)

/**
 * After an answer given on this screen: scrolls `box` so that the next waiting card is whole in view, or its top when it is taller than
 * the view. Undefined: there is none to show.
 */
export function showNext(box: HTMLElement, gone: string[], next: string | undefined): 'whole' | 'top' | undefined {
  const card = next && answeredHere(gone) ? rowOf(next) : null
  if (!card) return
  const view = box.getBoundingClientRect()
  const r = card.getBoundingClientRect()
  const tall = r.height > view.height
  box.scrollTop += r.top < view.top || tall ? r.top - view.top : Math.max(0, r.bottom - view.bottom)
  return tall ? 'top' : 'whole'
}
