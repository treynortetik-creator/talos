// Whoever reads further up keeps the line they are reading where it is on the screen, whatever gets another size around it: the window, a
// turned phone, the keyboard, the text size, older messages or a picture coming in above. The first line in view is remembered while the
// thread stands still, down to its first letter, and is put back in the same frame after a change of size. The browser's own
// scroll anchor is off here: the Mac app's engine has none, and none keeps a line that wraps anew.

import { rowsIn } from './farRows.ts'

/** A letter of a text, or a whole row (`at` -1), and how far down the screen it stood. */
type Spot = { node: Node; at: number; top: number }

/** Scroll positions are whole pixels on a Mac: less than this is no move. */
const LESS_THAN_A_PIXEL = 1

const range = typeof document === 'undefined' ? undefined : document.createRange()

/** Where the letters `from` up to `to` of `text` are. jsdom has no such measure. */
function letters(text: Text, from: number, to: number): DOMRect | undefined {
  range?.setStart(text, from)
  range?.setEnd(text, to)
  return range?.getBoundingClientRect?.()
}

/** The first letter of the first line inside `el` that is in view between `top` and `bottom`. */
function firstLetter(el: Element, top: number, bottom: number): Spot | undefined {
  for (const child of el.childNodes) {
    if (child instanceof Text) {
      if (!child.data.trim()) continue
      const all = letters(child, 0, child.length)
      if (!all?.height || all.bottom <= top || all.top >= bottom) continue
      let low = 0
      let high = child.length - 1
      while (low < high) {
        const mid = (low + high) >> 1
        if ((letters(child, 0, mid + 1)?.bottom ?? 0) > top) high = mid
        else low = mid + 1
      }
      return { node: child, at: low, top: letters(child, low, low + 1)?.top ?? 0 }
    }
    if (!(child instanceof Element)) continue
    const box = child.getBoundingClientRect()
    // no height: it may be a wrapper that draws nothing itself. A pixel wide: words for a screen reader only.
    if (box.height > 0 && (box.bottom <= top || box.top >= bottom || box.width <= 1)) continue
    const found = firstLetter(child, top, bottom)
    if (found) return found
  }
  return undefined
}

/** The box of a row; most rows are `contents` and have none of their own. */
const drawn = (row: Element | undefined): Element | undefined =>
  !row || row.getBoundingClientRect().height > 0 ? row : (row.firstElementChild ?? row)

function* rowsFrom(rows: HTMLCollection, first: number): Generator<HTMLElement> {
  for (let i = first; i < rows.length; i++) yield* rowsIn(rows[i] as Element)
}

/** So many rows are remembered. */
const ROWS = 3

/**
 * The first line in view, and what stands in for it when it is drawn anew ("Checking..." under a picture that loads): its row when that
 * begins in view, else the first line of the rows below.
 */
function spotsIn(box: HTMLElement, body: Element): Spot[] {
  const { top } = box.getBoundingClientRect()
  const bottom = top + box.clientHeight
  const rows = body.children
  const rect = (i: number) => drawn(rows[i])?.getBoundingClientRect()
  let low = 0
  let high = rows.length
  while (low < high) {
    const mid = (low + high) >> 1
    let i = mid
    while (i < high && !rect(i)?.height) i++ // a folded row
    if (i < high && (rect(i)?.bottom ?? 0) <= top) low = i + 1
    else high = mid
  }
  const spots: Spot[] = []
  const wholes: Spot[] = []
  for (const holder of rowsFrom(rows, low)) {
    const row = drawn(holder)
    const r = row?.getBoundingClientRect()
    if (!row || !r?.height) continue
    if (r.bottom <= top) continue // in a box that begins above the view
    if (r.top >= bottom) break
    const whole = { node: row, at: -1, top: r.top }
    // not a row of messages: the line of a day goes when older messages of that day come in
    const line = holder.dataset.findRow === undefined ? undefined : firstLetter(row, top, bottom)
    if (line) spots.push(line)
    if (line && r.top >= top) spots.push(whole)
    else wholes.push(whole)
    if (line && spots.length + wholes.length >= ROWS * 2) break
  }
  return [...spots, ...wholes]
}

/** Where `spot` is now; undefined when it is no longer drawn. */
function topOf({ node, at }: Spot): number | undefined {
  if (!node.isConnected) return undefined
  const r =
    node instanceof Text
      ? at < node.length
        ? letters(node, at, at + 1)
        : undefined
      : (node as Element).getBoundingClientRect()
  return r?.height ? r.top : undefined
}

export type HeldPlace = {
  /** Remembers the first line in view. */
  note: (box: HTMLElement) => void
  /** The thread scrolled. `by`: the app chose another place, the person's hand may have done it, or only the browser. */
  scrolled: (box: HTMLElement, by: 'page' | 'hand' | 'browser') => void
  /** The text got shorter (a wider column), and the browser cut the view off at the new end: nobody scrolled there. `hold` comes next. */
  cutOff: (box: HTMLElement) => boolean
  /** Sizes changed: puts the line back. False: there is none, or the view was put elsewhere since (it stood at `last` then). */
  hold: (box: HTMLElement, last: number) => boolean
}

/** The place of a reader in the thread whose rows are in `body`. */
export function heldPlace(body: Element): HeldPlace {
  let spots: Spot[] = []
  let scrollTop = Number.NaN
  let sizes = ''
  const sizesOf = (box: HTMLElement) => {
    const { width, height } = body.getBoundingClientRect()
    return [width, height, box.clientWidth, box.clientHeight].join(' ')
  }
  const note = (box: HTMLElement) => {
    if (box.clientHeight === 0) return // not on the screen
    spots = spotsIn(box, body)
    scrollTop = box.scrollTop
    sizes = sizesOf(box)
  }
  const cutOff = (box: HTMLElement) =>
    box.scrollTop < scrollTop && box.scrollHeight - box.scrollTop - box.clientHeight <= 1 && sizesOf(box) !== sizes
  return {
    note,
    cutOff,
    scrolled(box, by) {
      if (box.scrollTop === scrollTop) return // `hold` did it
      if (by === 'page' || sizesOf(box) === sizes) return note(box)
      // laid out anew in this very frame, and `hold` comes next: the line goes along with the hand, and with nothing else
      if (by === 'hand' && !cutOff(box)) for (const spot of spots) spot.top -= box.scrollTop - scrollTop
      scrollTop = box.scrollTop
    },
    hold(box, last) {
      if (box.clientHeight === 0 || last !== scrollTop) return false
      const spot = spots.find((s) => topOf(s) !== undefined)
      if (!spot) return false
      const by = (topOf(spot) ?? spot.top) - spot.top
      if (Math.abs(by) >= LESS_THAN_A_PIXEL) box.scrollTop += by
      // the line and its place stay as they were noted: the way back ends where it began, and rounding never adds up
      scrollTop = box.scrollTop
      sizes = sizesOf(box)
      return true
    },
  }
}
