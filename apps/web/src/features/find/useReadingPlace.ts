// Where the owner was reading when the find bar opened. However the bar goes (its X, Escape, "See all results"), the chat
// goes back there, so this hangs on the bar being gone and not on a button. Jump to latest, a sent message and opening the
// thread again are the owner choosing the end: Timeline.tsx then sets the place to 'end'.
import { type RefObject, useLayoutEffect } from 'react'
import { placeBox } from '../threads/farRows.ts'
import { clearOwnerScroll } from '../threads/ownerScroll.ts'

type Spot = { key: string; top: number }
export type ReadingPlace = 'end' | Spot | null

/** The first message `wanted` accepts, with how far down the view its top is. */
function rowAt(el: HTMLElement, wanted: (row: Element, key: string) => boolean): Spot | null {
  for (const holder of el.querySelectorAll<HTMLElement>('[data-find-row]')) {
    const row = holder.firstElementChild
    const key = holder.dataset.findRow as string
    if (row && wanted(row, key)) return { key, top: row.getBoundingClientRect().top - el.getBoundingClientRect().top }
  }
  return null
}

export function useReadingPlace(
  place: RefObject<ReadingPlace>,
  finding: boolean,
  view: {
    scrollRef: RefObject<HTMLDivElement | null>
    stick: RefObject<boolean>
    leftEnd: RefObject<boolean>
    untouched: RefObject<boolean>
    /** The reading aloud took the thread away from its end: its place is still the end. */
    awayForIt: () => boolean
    pinToBottom: (el: HTMLDivElement) => void
    settleAt: (el: HTMLDivElement) => void
  },
): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: only as the bar opens and as it goes
  useLayoutEffect(() => {
    const el = view.scrollRef.current
    if (!el) return
    if (finding) {
      place.current =
        (view.stick.current && !view.leftEnd.current) || view.awayForIt()
          ? 'end'
          : rowAt(el, (row) => placeBox(row).getBoundingClientRect().bottom > el.getBoundingClientRect().top)
      view.untouched.current = false
      return
    }
    const was = place.current
    place.current = null
    if (was === 'end') {
      clearOwnerScroll()
      return view.pinToBottom(el)
    }
    const row = was && rowAt(el, (_, key) => key === was.key)
    if (!row) return
    el.scrollTop += row.top - was.top
    view.settleAt(el)
  }, [finding])
}
