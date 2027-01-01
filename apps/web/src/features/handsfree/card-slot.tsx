import { type ReactNode, useEffect, useRef, useState } from 'react'

/** How long a card that has just arrived waits. */
const SETTLE_MS = 700

/**
 * Where a card stands on the Hands-free screen. It takes no click, finger or key until it has stood there for a moment. Give it the
 * card's id as `key`: each card then waits its own time, once.
 */
export function CardSlot({ children }: { children?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [])
  // A screen reader skips what is inert. If nothing else holds the focus by now, it goes to the card (not to one of its buttons).
  useEffect(() => {
    if (ready && document.activeElement === document.body) box.current?.focus({ preventScroll: true })
  }, [ready])
  return (
    <div className="hf-card" ref={box} tabIndex={-1} inert={!ready}>
      {children}
    </div>
  )
}
