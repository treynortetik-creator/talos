// The part of the screen the phone's keyboard leaves free (`visualViewport`). iOS does not shrink the page when the keyboard comes up:
// it shrinks only the visual viewport (and may scroll the page under it), so a screen that should sit on the keyboard has to follow it.
import { useEffect, useState } from 'react'

export type FreeArea = { height: number; top: number }

/**
 * The free area while `active` and the keyboard is really taking room (the visual viewport is shorter than the page's own window, or
 * the page was scrolled up under it); null otherwise, when the page's own layout is already right (a desktop, a browser that resizes
 * the page for the keyboard, the keyboard down).
 */
export function useFreeArea(active: boolean): FreeArea | null {
  const [area, setArea] = useState<FreeArea | null>(null)
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!active || !vv) {
      setArea(null)
      return
    }
    const read = () => {
      const shrunk = vv.height < window.innerHeight - 1 || vv.offsetTop > 0
      setArea((was) => {
        if (!shrunk) return was === null ? was : null
        const next = { height: Math.round(vv.height), top: Math.round(vv.offsetTop) }
        return was && was.height === next.height && was.top === next.top ? was : next
      })
    }
    read()
    vv.addEventListener('resize', read)
    vv.addEventListener('scroll', read)
    return () => {
      vv.removeEventListener('resize', read)
      vv.removeEventListener('scroll', read)
    }
  }, [active])
  return area
}

/**
 * Where to scroll the terminal's box so the cursor's row is the last one in view (a little air under it): `rowsTop` is where the
 * rows start inside the box's scrolled content, `rowsHeight` the height of all `rows` rows.
 */
export function cursorScrollTop(g: {
  rowsTop: number
  rowsHeight: number
  rows: number
  cursorY: number
  boxHeight: number
}): number | null {
  const rowHeight = g.rows > 0 ? g.rowsHeight / g.rows : 0
  if (!(rowHeight > 0)) return null
  return Math.max(0, Math.ceil(g.rowsTop + (g.cursorY + 1) * rowHeight + 8 - g.boxHeight))
}
