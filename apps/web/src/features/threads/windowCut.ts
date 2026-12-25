// After a long absence the relay replaces a thread's rows with its newest ones, in one frame (lib/socket-catchup-snapshot.ts). Whoever
// scrolled up to read stays on what they are reading when that is among the new rows too.
// The same keeps a reader's place when older rows come in above them (Timeline.tsx).

import { placeBox } from './farRows.ts'

/** The messages and cards in view, topmost first, and how far below the view's top each one starts. */
export type Places = Array<{ at: string; top: number }>

const topIn = (box: Element, el: Element) => el.getBoundingClientRect().top - box.getBoundingClientRect().top

export function placesInView(box: HTMLElement): Places {
  return [...box.querySelectorAll<HTMLElement>('[data-msg-id], [id^="card-"]')].flatMap((el) => {
    const row = placeBox(el)
    if (
      row !== el &&
      (topIn(box, row) >= box.clientHeight || topIn(box, row) + row.getBoundingClientRect().height <= 0)
    )
      return []
    const top = topIn(box, el)
    if (top >= box.clientHeight || top + el.getBoundingClientRect().height <= 0) return []
    const { msgId } = el.dataset
    return [{ at: msgId ? `[data-msg-id="${CSS.escape(msgId)}"]` : `#${CSS.escape(el.id)}`, top }]
  })
}

/** Puts the first of `places` that is still there back where it was. False: none is. */
export function backToPlace(box: HTMLElement, places: Places): boolean {
  for (const { at, top } of places) {
    const el = box.querySelector(at)
    if (!el) continue
    box.scrollTop += topIn(box, el) - top
    return true
  }
  return false
}
