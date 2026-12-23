import { type MouseEvent, type RefObject, useEffect, useRef, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconArrowDown } from '../../ui/icons.tsx'
import { useUndoShown } from '../inbox/undo.tsx'
import { jumpLabel } from './jumpToLatest.ts'

/** A button of a card. The line a finished card folds into is not one: the arrow may lie over it, as over any message. */
function isCardButton(el: Element): boolean {
  const button = el.closest('[data-card-id] button')
  return button !== null && button.querySelector('[data-testid="collapse-line"]') === null
}

/**
 * True while a card's button lies under the arrow's place: its centre and four corners are looked at, once per frame after a
 * scroll or a size change, and only while the arrow would show.
 */
function useOverCardButton(arrow: RefObject<HTMLButtonElement | null>, show: boolean, fresh: number, low: boolean) {
  const [over, setOver] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a count or a moved corner changes the place to look at
  useEffect(() => {
    const el = arrow.current
    // jsdom has no elementsFromPoint
    if (!show || !el || typeof document.elementsFromPoint !== 'function') return
    let frame = 0
    const look = () => {
      frame = 0
      const r = el.getBoundingClientRect()
      const points: [number, number][] = [
        [r.left + r.width / 2, r.top + r.height / 2],
        [r.left + 1, r.top + 1],
        [r.right - 1, r.top + 1],
        [r.left + 1, r.bottom - 1],
        [r.right - 1, r.bottom - 1],
      ]
      setOver(points.some(([x, y]) => document.elementsFromPoint(x, y).some(isCardButton)))
    }
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(look)
    }
    soon()
    // a scroll does not bubble: caught on its way down
    document.addEventListener('scroll', soon, true)
    window.addEventListener('resize', soon)
    // the messages' box, and what grows inside its scroller
    const box = el.parentElement?.parentElement
    const sizes = typeof ResizeObserver === 'undefined' || !box ? null : new ResizeObserver(soon)
    if (box) for (const n of [box, ...box.querySelectorAll(':scope > * > *')]) sizes?.observe(n)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('scroll', soon, true)
      window.removeEventListener('resize', soon)
      sizes?.disconnect()
    }
  }, [arrow, show, fresh, low])
  return over
}

/**
 * Jump to latest, in the bottom-right corner: clear of the composer, and of the Undo strip while that lies over the end of the
 * messages. `fresh` counts what arrived since the owner scrolled away. It is never over a card's button: it is hidden there,
 * keeping its place, until the place is free.
 */
export function JumpCorner(p: { show: boolean; fresh: number; onJump: (e: MouseEvent<HTMLButtonElement>) => void }) {
  const undo = useUndoShown()
  const arrow = useRef<HTMLButtonElement>(null)
  const over = useOverCardButton(arrow, p.show, p.fresh, !undo)
  return (
    <div
      className={cn(
        'pointer-events-none absolute right-3 flex flex-col items-end gap-2 [&>*]:pointer-events-auto',
        undo ? 'bottom-20' : 'bottom-3',
      )}
    >
      {p.show && (
        <button
          ref={arrow}
          type="button"
          data-testid="jump-to-latest"
          aria-label={jumpLabel(p.fresh)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={p.onJump}
          className={cn(
            'inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-pill border border-line bg-surface px-3 text-sm font-medium text-text shadow-[0_2px_8px_rgb(0_0_0/0.25)] focus-visible:outline-2 focus-visible:outline-focus',
            // still laid out, so the place can be looked at; no tap and no screen reader reaches it
            over && 'invisible',
          )}
        >
          <IconArrowDown width={18} height={18} />
          {p.fresh > 0 && (
            <span
              data-testid="jump-count"
              className="grid min-w-5 place-items-center rounded-pill bg-accent px-1.5 text-xs font-semibold tabular-nums text-on-accent"
            >
              {p.fresh > 99 ? '99+' : p.fresh}
            </span>
          )}
        </button>
      )}
    </div>
  )
}
