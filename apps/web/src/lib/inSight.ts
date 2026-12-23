// Whether the owner can read a button right now, and how to bring one that is out of sight back. A key press goes to the button that
// has the focus, wherever that has gone since: an answer button (pressArm.ts) takes Enter and Space only while it is in sight.

type Edges = { top: number; bottom: number; left: number; right: number }
const within = (a: Edges, b: Edges): Edges => ({
  top: Math.max(a.top, b.top),
  bottom: Math.min(a.bottom, b.bottom),
  left: Math.max(a.left, b.left),
  right: Math.min(a.right, b.right),
})

/** What is not under the on-screen keyboard. */
function screenEdges(): Edges {
  const vv = window.visualViewport
  if (!vv) return { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth }
  return {
    top: vv.offsetTop,
    left: vv.offsetLeft,
    bottom: vv.offsetTop + vv.height,
    right: vv.offsetLeft + vv.width,
  }
}

/** The boxes around `el` that cut off what does not fit in them, the innermost first. */
function boxesAround(el: HTMLElement): HTMLElement[] {
  const boxes: HTMLElement[] = []
  for (let p = el.parentElement; p && p !== el.ownerDocument.body; p = p.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(p)
    if (/auto|scroll|hidden|clip|overlay/.test(`${overflowX} ${overflowY}`)) boxes.push(p)
  }
  return boxes
}

/** Its middle, where the words are, is on the screen, inside every box around it, and under nothing else. */
export function inSight(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect()
  if (r.height === 0) return true // not laid out (a test page): nothing to go by
  const seen = boxesAround(el).reduce((edges, box) => within(edges, box.getBoundingClientRect()), screenEdges())
  const x = r.width / 4
  const y = r.height / 4
  if (r.top + y < seen.top || r.bottom - y > seen.bottom || r.left + x < seen.left || r.right - x > seen.right)
    return false
  return [r.left + x, r.left + 2 * x, r.right - x].every((at) => {
    const hit = document.elementFromPoint?.(at, r.top + 2 * y)
    return !hit || el.contains(hit)
  })
}

/**
 * Brings the card `el` stands in into view, or `el` itself when the card is taller than the view. The boxes are scrolled one by one,
 * never with scrollIntoView: that moves the page too (keyboardViewport.ts).
 */
export function bringIntoSight(el: HTMLElement): void {
  const card = el.closest<HTMLElement>('[data-card-id]') ?? el
  for (const box of boxesAround(el)) {
    if (box.scrollHeight <= box.clientHeight) continue
    const view = within(box.getBoundingClientRect(), screenEdges())
    const center = (what: HTMLElement) => {
      const r = what.getBoundingClientRect()
      box.scrollTop += (r.top + r.bottom) / 2 - (view.top + view.bottom) / 2
    }
    const r = card.getBoundingClientRect()
    const fits = r.height <= view.bottom - view.top
    if (fits && (r.top < view.top || r.bottom > view.bottom)) center(card)
    if (!inSight(el)) center(el)
  }
}
