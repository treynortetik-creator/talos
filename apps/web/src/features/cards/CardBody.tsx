// The body of a card, folded after 12 lines with a link that says how many more there are (issue 2374). The lines are counted as
// drawn (a paragraph that wraps on a phone is many lines), again when the width or the text size changes.
import { useLayoutEffect, useRef, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { CardMarkdown } from './CardMarkdown.tsx'
import { revealHidden } from './util.ts'

const BODY_PREVIEW_LINES = 12

type Drawn = {
  lines: number
  /** Formatted text: the bottom of its last line shown when folded, in px. */
  cut?: number | undefined
}

/** The bottom of every drawn line of text in `root`, from its top. Text side by side (bold words, table cells) is one line. */
export function lineBottoms(root: HTMLElement): number[] {
  const range = document.createRange()
  if (typeof range.getClientRects !== 'function') return []
  const top = root.getBoundingClientRect().top
  const rects: DOMRect[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.parentElement?.closest('button')) continue // a code block's Copy and Wrap
    range.selectNodeContents(n)
    for (const r of Array.from(range.getClientRects())) if (r.width > 0 && r.height > 0) rects.push(r)
  }
  rects.sort((a, b) => a.top - b.top)
  const bottoms: number[] = []
  for (const r of rects) {
    const last = bottoms.length - 1
    const bottom = r.bottom - top
    if (last >= 0 && (r.top + r.bottom) / 2 - top < (bottoms[last] as number))
      bottoms[last] = Math.max(bottoms[last] as number, bottom)
    else bottoms.push(bottom)
  }
  return bottoms
}

/** What is on screen, or null when nothing is laid out (a hidden tab, a test). */
function measure(el: HTMLElement, markdown: boolean): Drawn | null {
  if (markdown) {
    const bottoms = lineBottoms(el)
    const cut = bottoms[BODY_PREVIEW_LINES - 1]
    return bottoms.length > 0 ? { lines: bottoms.length, cut: cut === undefined ? undefined : Math.ceil(cut) } : null
  }
  const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight)
  return el.scrollHeight > 0 && lineHeight > 0 ? { lines: Math.round(el.scrollHeight / lineHeight) } : null
}

export function CardBody({ text, markdown }: { text: string; markdown: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const [showAll, setShowAll] = useState(false)
  const [drawn, setDrawn] = useState<Drawn | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the text is the trigger for a fresh count
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const count = () => {
      const next = measure(el, markdown)
      setDrawn((was) => (was?.lines === next?.lines && was?.cut === next?.cut ? was : next))
    }
    count()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(count)
    ro.observe(el)
    // folded formatted text keeps its height when what is inside grows (a formula drawn late)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [text, markdown])
  const more = (drawn?.lines ?? text.split('\n').length) - BODY_PREVIEW_LINES
  const folded = more > 0 && !showAll
  return (
    <>
      {markdown ? (
        // the app's own sanitising renderer (no raw HTML, links leave only through the platform); hidden characters
        // are turned into visible tokens first, like every other line of a card
        <div
          ref={box}
          data-testid="card-body"
          className={cn(
            'break-words text-md text-text',
            // the last line shown fades but stays readable: it is not one of the hidden lines
            folded &&
              'max-h-72 overflow-hidden [mask-image:linear-gradient(to_bottom,#000_calc(100%-2.5rem),rgb(0_0_0/0.4))]',
          )}
          style={folded && drawn?.cut !== undefined ? { maxHeight: drawn.cut } : undefined}
        >
          <CardMarkdown text={text} />
        </div>
      ) : (
        <div
          ref={box}
          data-testid="card-body"
          className={cn('whitespace-pre-wrap break-words text-md text-text', folded && 'line-clamp-12')}
        >
          {revealHidden(text)}
        </div>
      )}
      {more > 0 ? (
        <button
          type="button"
          className="mt-1 min-h-11 text-sm text-accent-text underline"
          onClick={() => setShowAll((v) => !v)}
        >
          {showAll ? 'Show less' : `Show all, ${more} more ${more === 1 ? 'line' : 'lines'}`}
        </button>
      ) : null}
    </>
  )
}
