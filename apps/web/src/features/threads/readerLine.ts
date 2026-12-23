// A reader in the middle of a reply that is being written keeps their line when the finished message takes its place. The live row goes
// and the message comes, in one frame or a moment later, and the thread is too short in between: the browser cuts the view off at the
// start of the reply. The message is not as tall either (a quote on top, a strip under each code block, a diagram for its text), so it
// is the line that is kept, not a scroll position. The line is noted while the live row still stands.
//
// A card that waits stands above the live row but below the message, so it moves as the message comes. Whoever has such a card in view
// and the first lines of the reply under it is reading those lines: they stay. With no line in view the card stays.

/** What counts as a line: the pieces a reply is made of, the same in the live row and in the message. */
const LINES = 'p, li, tr, pre, h1, h2, h3, h4, h5, h6'

type Line = {
  /** Which piece of the text is at the top of the view, how it begins, and how far below the view's top it starts. -1: none, the reader is above the reply. */
  n: number
  text: string
  top: number
  /** A card in the view, and where its top is: it is kept when there is no line to keep. */
  card?: { el: Element; top: number }
  /** Where the view was left. Anything but the browser that moves it from there ends this. */
  scrollTop: number
  /** The message that took over, once it is there. */
  key?: string
  /** The message was there before the live row went: that row. When it goes, this line is the right one already. */
  early?: Element
}

let line: Line | null = null
/** The last message that took over: it does so once, also when the next reply begins with the same words. */
let took: string | undefined

const beginning = (el: Element | null | undefined) => (el?.textContent ?? '').slice(0, 40)
const topIn = (box: Element, el: Element) => el.getBoundingClientRect().top - box.getBoundingClientRect().top

/**
 * The live row of `thread` is about to go. Whoever is at the end of the thread follows it as ever: no line is noted.
 * `key`: its message has been drawn above it already, and has pushed it down. True when that is the same text, and the line was noted.
 */
export function noteLine(thread: string, key?: string): boolean {
  if (typeof document === 'undefined') return false
  if (key !== undefined && key === took) return false
  const live = document.querySelector(`[data-live-thread="${CSS.escape(thread)}"]`)
  if (key === undefined) {
    if (live && line?.early === live) return false
    line = null // of an earlier reply: this one is another text
  }
  const box = live?.closest<HTMLElement>('[data-testid="timeline"]')
  if (!live || !box || box.scrollHeight - box.scrollTop - box.clientHeight <= 1) return false
  const row = key === undefined ? null : box.querySelector(`[data-msg-id="${CSS.escape(key)}"]`)
  if (
    key !== undefined &&
    beginning(row?.querySelector('.prose-talos')) !== beginning(live.querySelector('.prose-talos'))
  )
    return false
  const pushed = (el: Element) =>
    row && row.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING ? row.getBoundingClientRect().height : 0
  const topWas = (el: Element) => topIn(box, el) - pushed(el)
  const inView = (el: Element) => topWas(el) < box.clientHeight && topWas(el) + el.getBoundingClientRect().height > 0
  line = { n: -1, text: '', top: 0, scrollTop: box.scrollTop, ...(key === undefined ? {} : { early: live }) }
  const card = [...box.querySelectorAll('[id^="card-"]')].find(inView)
  if (card) line.card = { el: card, top: topWas(card) }
  const pieces = [...live.querySelectorAll(LINES)]
  if (topWas(live) > 0 && !(card && pieces.some(inView))) return true
  // the innermost piece the view's top edge runs through, or the first one below the edge
  let n = pieces.findLastIndex((el) => topWas(el) <= 0 && topWas(el) + el.getBoundingClientRect().height > 0)
  if (n < 0) n = pieces.findIndex((el) => topWas(el) > 0)
  const piece = pieces[n]
  if (piece) line = { ...line, n, text: beginning(piece), top: topWas(piece) }
  return true
}

/** The owner scrolled, or another thread was opened. */
export const dropLine = (): void => {
  line = null
}

/** The live row has gone and its message is not there yet: a view at the end now was put there by the browser. */
export const lineWaits = (): boolean => line !== null && line.key === undefined

/** Puts the noted line back where it was in `box`. `key`: the message that took over; without it, the one from before. False: no line. */
export function keepLine(box: HTMLElement, key?: string): boolean {
  if (!line) return false
  if (line.key === undefined && key === undefined) return true // its message is not there yet
  const cutOff = box.scrollTop < line.scrollTop && box.scrollHeight - box.scrollTop - box.clientHeight <= 1
  if (key !== undefined) took = key
  // a line that belongs to an earlier message stays that message's
  if (key !== undefined && (line.key ?? key) === key) line.key = key
  else if (Math.abs(box.scrollTop - line.scrollTop) > 1 && !cutOff) {
    line = null // Jump, a turn picked, a card shown
    return false
  }
  if (line.n < 0 && line.card?.el.isConnected) box.scrollTop += topIn(box, line.card.el) - line.card.top
  // for a reader above the reply, with no card in view, nothing that they see has changed
  else if (line.n < 0) box.scrollTop = line.scrollTop
  else toPlace(box, line, line.key ?? '')
  line.scrollTop = box.scrollTop
  return true
}

function toPlace(box: HTMLElement, { n, text, top }: Line, key: string): void {
  const pieces = [
    ...(box.querySelector(`[data-msg-id="${CSS.escape(key)}"] .prose-talos`)?.querySelectorAll(LINES) ?? []),
  ]
  const same = (el: Element | undefined) => el !== undefined && beginning(el) === text
  const piece = same(pieces[n]) ? pieces[n] : (pieces.find(same) ?? pieces[n])
  if (!piece) return
  if (piece.getBoundingClientRect().height > 0) box.scrollTop += topIn(box, piece) - top
  else {
    // a diagram stands there now instead of its text: its start is shown, right after the piece before it
    const before = pieces.slice(0, n).findLast((el) => el.getBoundingClientRect().height > 0)
    if (before) box.scrollTop += topIn(box, before) + before.getBoundingClientRect().height
  }
}
