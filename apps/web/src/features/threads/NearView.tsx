// The frame around one attachment in the timeline. A thread can hold ninety videos, sounds and files: asking the server for all of them
// as it opens is slow, and a phone gives up on some. So an attachment asks for nothing until it is near the view, and a video lets go of
// its file again when it is far away.
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { NearContext } from './media.ts'

/** Near: within one view above or below. Far: more than two away. In between nothing changes, so a small scroll back and forth loads nothing. */
const NEAR = '100% 0px'
const FAR = '200% 0px'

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
  const value = useMemo(() => ({ near, seen }), [near, seen])
  return (
    <div ref={box} className={className}>
      <NearContext.Provider value={value}>{children}</NearContext.Provider>
    </div>
  )
}
