// Opening a thread takes a moment to land: rows still catch up, pictures and diagrams load, cards take their height. Until that
// is over the end of the thread wins, also over an answer button in view (heldShift in lib/pressArm.ts). A button that moves
// meanwhile takes no press until it has been still again: that rule is the button's own and is not touched here.
import { armClock } from '../../lib/pressArm.ts'

/** Nothing changed for this long, and nothing below is still loading: the owner can be reading, so the open is over. */
export const LAND_QUIET_MS = 3000
/** Over by then in any case: a reply that keeps growing must not move a button away for ever. */
export const LAND_MAX_MS = 10_000

export type Landing = { since: number; changed: number; waiting: boolean }

/**
 * A picture or a diagram that has not been drawn yet, in the view, below it, or up to `above` px over it. For the end only what
 * is not above the view matters.
 */
function stillLoading(box: HTMLElement, above = 0): boolean {
  const top = box.getBoundingClientRect().top - above
  return [...box.querySelectorAll<HTMLElement>('img, pre:not([hidden]) > code.language-mermaid')].some(
    (el) => !(el instanceof HTMLImageElement && el.complete) && el.getBoundingClientRect().bottom > top,
  )
}

export function startLanding(box: HTMLElement): Landing {
  const now = armClock.now()
  return { since: now, changed: now, waiting: stillLoading(box) }
}

/** The thread changed while landing: the quiet starts over. */
export function noteLanding(l: Landing, box: HTMLElement): void {
  l.changed = armClock.now()
  l.waiting = stillLoading(box)
}

export function hasLanded(l: Landing): boolean {
  const now = armClock.now()
  return now - l.since >= LAND_MAX_MS || (now - l.changed >= LAND_QUIET_MS && !l.waiting)
}

/** How long after a picture loaded the browser may still move the view for it. */
export const PICTURE_MS = 1000

/**
 * Whether a picture near the view (while an open lands: anywhere above or below it) is loading or has just loaded (`loadedAt`). WebKit then folds its box and opens it again within one
 * frame: the view is pushed up from the end, although the content is as tall as before when the scroll event comes.
 */
export const pictureSettling = (box: HTMLElement, loadedAt: number, landing: boolean): boolean =>
  performance.now() - loadedAt < PICTURE_MS ||
  stillLoading(box, landing ? Number.POSITIVE_INFINITY : 2 * box.clientHeight)
