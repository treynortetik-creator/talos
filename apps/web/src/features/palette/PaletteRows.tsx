// The palette's rows, with a heading over the recent threads an empty box starts with.
import { Fragment } from 'react'
import type { PaletteItem } from './items.ts'
import { PALETTE_TEXT } from './text.ts'

export function PaletteRows({
  items,
  active,
  listId,
  onHover,
  onRun,
}: {
  items: readonly PaletteItem[]
  active: number
  listId: string
  onHover: (n: number) => void
  onRun: (it: PaletteItem) => void
}) {
  const recent = items.filter((it) => it.group === PALETTE_TEXT.recentGroup).length
  const heading = (n: number) =>
    recent === 0 ? null : n === 0 ? PALETTE_TEXT.recentGroup : n === recent ? PALETTE_TEXT.restGroup : null
  return (
    <>
      {items.map((it, n) => (
        <Fragment key={it.id}>
          {heading(n) && (
            <div
              aria-hidden="true"
              className="px-3 pt-2 pb-1 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2"
            >
              {heading(n)}
            </div>
          )}
          <div
            id={`${listId}-${n}`}
            role="option"
            tabIndex={-1}
            aria-selected={n === active}
            onPointerDown={(e) => e.preventDefault()} // a click on a row keeps focus in the box (the slash picker's rule)
            onMouseMove={() => onHover(n)}
            onClick={() => onRun(it)}
            aria-disabled={it.disabled ? true : undefined}
            onKeyDown={() => {}}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-button px-3 text-sm aria-selected:bg-surface-2"
          >
            <span data-mask={it.thread ? true : undefined} className="min-w-0 flex-1 truncate">
              {it.label}
            </span>
            {it.hint && <span className="shrink-0 text-xs text-text-2">{it.hint}</span>}
            {it.shortcut && (
              <kbd className="shrink-0 rounded-button border border-line px-1.5 font-mono text-xs text-text-2">
                {it.shortcut}
              </kbd>
            )}
          </div>
        </Fragment>
      ))}
    </>
  )
}
