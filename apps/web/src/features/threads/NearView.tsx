// The frame around one attachment in the timeline. A thread can hold ninety videos, sounds and files: asking the server for all of them
// as it opens is slow, and a phone gives up on some. So an attachment asks for nothing until it is near the view, and a video lets go of
// its file again when it is far away.
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { NearContext } from './media.ts'

/** Near: within one view above or below. Far: more than two away. In between nothing changes, so a small scroll back and forth loads nothing. */
const NEAR = '100% 0px'
const FAR = '200% 0px'

type Keeper = { sizes: ResizeObserver; heights: Map<Element, number>; stop: () => void }
const keepers = new WeakMap<HTMLElement, Keeper>()

/** Safari on iOS 27 and Chromium keep the place themselves; the Mac app's engine does not. */
const browserKeepsPlace = (): boolean =>
  typeof CSS !== 'undefined' && CSS.supports?.('overflow-anchor', 'auto') === true

/**
 * What loads above the view, or partly above it, may turn out taller or shorter than its box: the view goes along, before the frame is
 * painted. Only where the browser does not do this itself (it does so at no fixed moment, so its move cannot be told and made up for).
 * One watcher for all attachments of a thread, since several can change in one frame.
 */
function keepPlaceOver(scroller: HTMLElement, el: Element): () => void {
  let keeper = keepers.get(scroller)
  if (!keeper) {
    const heights = new Map<Element, number>()
    let rest = 0 // of a pixel: the Mac's scroll positions are whole ones, and what is lost would add up
    const move = (by: number) => {
      const to = scroller.scrollTop + by + rest
      scroller.scrollTop = to
      rest = Math.abs(to - scroller.scrollTop) < 1 ? to - scroller.scrollTop : 0
    }
    // at the end: the thread follows it by itself, and after it got shorter the browser has moved the view up already
    const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1
    const sizes = new ResizeObserver((entries) => {
      const edge = scroller.getBoundingClientRect().top
      let by = 0
      for (const { target } of entries) {
        const r = target.getBoundingClientRect()
        const was = heights.get(target)
        heights.set(target, r.height)
        if (was !== undefined && r.height > 0 && r.top < edge) by += r.height - was
      }
      if (by === 0 || atEnd()) return
      move(by)
    })
    const stop = () => {
      sizes.disconnect()
      keepers.delete(scroller)
    }
    keeper = { sizes, heights, stop }
    keepers.set(scroller, keeper)
  }
  const { sizes, heights, stop } = keeper
  heights.set(el, el.getBoundingClientRect().height)
  sizes.observe(el)
  return () => {
    sizes.unobserve(el)
    heights.delete(el)
    if (heights.size === 0) stop()
  }
}

export function NearView({ className, children }: { className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined')
  const [seen, setSeen] = useState(near)
  useEffect(() => {
    const el = box.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    // a margin only widens the observer's own root, so the root has to be the box that scrolls
    const root = el.closest('[data-testid="timeline"]')
    const enters = new IntersectionObserver(
      (rows) => {
        if (!rows.at(-1)?.isIntersecting) return
        setNear(true)
        setSeen(true)
      },
      { root, rootMargin: NEAR },
    )
    const leaves = new IntersectionObserver((rows) => rows.at(-1)?.isIntersecting === false && setNear(false), {
      root,
      rootMargin: FAR,
    })
    enters.observe(el)
    leaves.observe(el)
    return () => {
      enters.disconnect()
      leaves.disconnect()
    }
  }, [])
  useEffect(() => {
    const el = box.current
    const scroller = el?.closest<HTMLElement>('[data-testid="timeline"]')
    if (el && scroller && typeof ResizeObserver !== 'undefined' && !browserKeepsPlace())
      return keepPlaceOver(scroller, el)
  }, [])
  const value = useMemo(() => ({ near, seen }), [near, seen])
  return (
    <div ref={box} className={className}>
      <NearContext.Provider value={value}>{children}</NearContext.Provider>
    </div>
  )
}
