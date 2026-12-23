// A card that resolves swaps its buttons for a one-line status, and the button that had focus is removed with them: focus
// would drop to the page. If focus was in the card (or the card's own button took it before the swap), put it on the status.
// The thread must not scroll to it: an answered card moves up the thread, and the cards still waiting would leave the screen.
import { type RefObject, useLayoutEffect, useRef } from 'react'

export function useFocusStatusOnResolve(root: RefObject<HTMLElement | null>, collapsed: boolean) {
  const was = useRef(collapsed)
  const had = useRef(false)
  // Read during render, while the DOM is still the old one. Focus on something else clears it; a removed button (focus on
  // the page body) leaves it set, so the intermediate "Sending…" card does not lose the hand-off.
  const active = document.activeElement
  if (root.current?.contains(active)) had.current = true
  else if (active && active !== document.body) had.current = false
  useLayoutEffect(() => {
    const now = document.activeElement
    const lost = !now || now === document.body || !!root.current?.contains(now)
    if (collapsed && !was.current && had.current && lost)
      root.current?.querySelector<HTMLElement>('[data-card-status]')?.focus({ preventScroll: true })
    if (collapsed) had.current = false
    was.current = collapsed
  }, [collapsed, root])
}
