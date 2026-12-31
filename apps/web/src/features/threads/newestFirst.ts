// A thread opens with its newest rows drawn, which is all the first picture shows. The rows before them follow above the view, some in
// each frame, and nothing in view moves (Timeline.tsx puts the thread back where it was).
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

const FIRST_ROWS = 40
/** So few that the frame they come in is hardly late. A thread with thousands takes more at once, to be whole within MOST_FRAMES. */
const ROWS_A_FRAME = 20
const MOST_FRAMES = 16
/** A first picture of fewer views than this would not do: the rest is drawn with it. */
const ENOUGH_VIEWS = 2
/** It never waits for longer than this many frames. */
const MAX_WAITS = 60

/**
 * How many of the oldest rows are not drawn yet; `drawAll` draws them now. `drawFrom` can bring earlier rows in. `wait`: not in this frame.
 * `atEnd`: the thread stands at its end; for a reader who left it the rest comes in one go.
 */
export function useNewestFirst(
  scroller: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  rows: number,
  { drawFrom, wait, atEnd }: { drawFrom: (left: number) => number; wait: () => boolean; atEnd: () => boolean },
): { left: number; drawAll: () => void } {
  const [left, setLeft] = useState(() => Math.max(0, rows - FIRST_ROWS))
  if (left > 0) {
    const from = drawFrom(left)
    if (from < left) setLeft(from)
  }
  const asked = useRef({ wait, atEnd })
  asked.current = { wait, atEnd }
  const [step] = useState(() => Math.max(ROWS_A_FRAME, Math.ceil(left / MOST_FRAMES)))
  const part = useRef<number>(undefined)
  useLayoutEffect(() => {
    const el = scroller.current
    const body = content.current
    if (!el || !body || (left === 0 && part.current === undefined)) return
    if (left > 0 && el.scrollHeight < ENOUGH_VIEWS * el.clientHeight) return setLeft(0)
    // Heights have fractions and scroll places have none: the thread keeps its first fraction, or what is in view would tremble.
    body.style.paddingTop = ''
    const now = body.getBoundingClientRect().height % 1
    part.current ??= now
    body.style.paddingTop = `${(part.current - now + 1) % 1}px`
  }, [left, scroller, content])
  useEffect(() => {
    if (left === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let frame = 0
    let waits = 0
    const afterPaint = () => {
      frame = requestAnimationFrame(() => {
        timer = setTimeout(() => {
          if (waits++ < MAX_WAITS && asked.current.wait()) afterPaint()
          else {
            const next = asked.current.atEnd() ? Math.max(0, left - step) : 0
            flushSync(() => setLeft(next)) // at once: a scroll that began in between would be lost
          }
        })
      })
    }
    afterPaint()
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  }, [left, step])
  return { left, drawAll: () => setLeft(0) }
}
