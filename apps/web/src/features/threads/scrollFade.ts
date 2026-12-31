import { type RefObject, useEffect } from 'react'

const SCROLLERS = 'table, pre > code'

function mark(el: Element): void {
  el.toggleAttribute('data-more-right', el.scrollLeft + el.clientWidth < el.scrollWidth - 1)
  if (el instanceof HTMLElement && el.matches('pre > code')) el.tabIndex = el.scrollWidth > el.clientWidth + 1 ? 0 : -1
  // Wrap shows only where it does something: a line is wider than the block, or the block is wrapped now and can go back.
  const pre = el.closest('pre')
  const wrap = pre?.querySelector<HTMLElement>('[data-wrap-code]')
  if (wrap) wrap.hidden = el.scrollWidth <= el.clientWidth + 1 && !pre?.hasAttribute('data-wrap')
}

/** Marks each table and code block that has more to its right, so app.css can fade that edge. */
export function useScrollFade(box: RefObject<HTMLElement | null>, html: string): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: html changes when the blocks are replaced
  useEffect(() => {
    const el = box.current
    const scrollers = Array.from(el?.querySelectorAll(SCROLLERS) ?? [])
    if (!el || scrollers.length === 0) return
    const all = () => scrollers.forEach(mark)
    const onScroll = (e: Event) => {
      if (e.target instanceof Element && e.target.matches(SCROLLERS)) mark(e.target)
    }
    // a scroll event does not bubble, but it can be caught on its way down
    el.addEventListener('scroll', onScroll, { capture: true, passive: true })
    // The observer also reports once at the start, after layout. It covers a turned phone, a new text size and Wrap.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(all)
    if (ro) for (const s of scrollers) ro.observe(s)
    else all()
    return () => {
      el.removeEventListener('scroll', onScroll, { capture: true })
      ro?.disconnect()
    }
  }, [box, html])
}

/** Measures one block again now, so the fade goes in the same paint as the Wrap tap that made it needless. */
export function remeasure(block: Element | null | undefined): void {
  for (const el of Array.from(block?.querySelectorAll(':scope > code') ?? [])) mark(el)
}
