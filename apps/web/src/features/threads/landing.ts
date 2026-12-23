// The browser moves the view by itself when something in the thread is taken out and put back, or drawn anew. The thread asks this
// to tell such a move from the owner's scroll.
import { type RefObject, useLayoutEffect, useRef, useState } from 'react'

/** A picture or a diagram that has not been drawn yet, in the view, below it, or up to `above` px over it. */
function stillLoading(box: HTMLElement, above: number): boolean {
  const top = box.getBoundingClientRect().top - above
  return [...box.querySelectorAll<HTMLElement>('img, pre:not([hidden]) > code.language-mermaid')].some(
    (el) => !(el instanceof HTMLImageElement && el.complete) && el.getBoundingClientRect().bottom > top,
  )
}

/** How long after a picture loaded the browser may still move the view for it. */
export const PICTURE_MS = 1000

/**
 * A picture or a file near the view that is still loading may take a row of 52 px out and put it back (its Share control did, on
 * every open). With room for larger text. A reader's page is more, and the first steps of a smooth scroll are less.
 */
const isFold = (moved: number) => moved >= 40 && moved < 100

type BrowserMoves = {
  /** A picture in the thread has loaded. */
  loaded: () => void
  /** Whether the browser itself moved the view up by `moved` px. `untouched`: the owner has done nothing in the thread since opening it. */
  explain: (box: HTMLElement, moved: number, untouched: boolean) => boolean
}

/**
 * The moves up that are the browser's own, at an unchanged height, in the thread whose rows are in `content`. When something on the
 * thread's screen is taken out and put back, or drawn anew (a growing reply, an attachment's control, the bar above the messages), the
 * content or the view is shorter for an instant and the browser clamps the view up. That move comes before the next frame, always:
 * measured on a Mac, also with the page blocked for 250 ms at a time, when it came up to 267 ms after the change. So it is a frame that
 * counts, not a time.
 *
 * `settled` is called a frame after such a change: a row followed in that instant ends short, and as the height is what it was, no
 * scroll event and no resize tells of it.
 */
export function useBrowserMoves(content: RefObject<HTMLElement | null>, settled: () => void): BrowserMoves {
  const onSettled = useRef(settled)
  onSettled.current = settled
  const state = useRef({ loadedAt: Number.NEGATIVE_INFINITY, redrawn: false })
  useLayoutEffect(() => {
    if (!content.current) return
    let frame = 0
    const seen = new MutationObserver(() => {
      state.current.redrawn = true
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        state.current.redrawn = false
        onSettled.current()
      })
    })
    // the whole screen of the thread: the bar above the messages, a banner or a strip takes its room from the view
    seen.observe(content.current.closest('[data-testid="thread-screen"]') ?? content.current, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: ['class', 'style', 'hidden'],
    })
    return () => {
      seen.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [content])
  const [moves] = useState<BrowserMoves>(() => ({
    loaded: () => {
      state.current.loadedAt = performance.now()
    },
    explain: (box, moved, untouched) =>
      (untouched && state.current.redrawn) ||
      performance.now() - state.current.loadedAt < PICTURE_MS ||
      (isFold(moved) && stillLoading(box, (untouched ? 8 : 2) * box.clientHeight)),
  }))
  return moves
}
