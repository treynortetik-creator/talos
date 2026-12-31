import { useEffect, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { clearRecent, loadRecent, pushRecent, RECENT_KEY } from './logic.ts'

/** Pressed with the keyboard, a button here goes with its list: the search box takes the focus. A tap or click leaves it where it is. */
function backToBox(button: HTMLElement) {
  if (document.activeElement !== button) return
  let at = button.parentElement
  while (at && !at.querySelector('input[type="search"]')) at = at.parentElement
  at?.querySelector<HTMLElement>('input[type="search"]')?.focus()
}

/** Mounted only while the box is empty. Opening it never runs a search. */
export function RecentSearches({
  onPick,
  chrome = false,
  compact = false,
}: {
  onPick: (query: string) => void
  chrome?: boolean
  compact?: boolean
}) {
  const [recent, setRecent] = useState(loadRecent)
  useEffect(() => {
    const refresh = () => setRecent(loadRecent())
    window.addEventListener(RECENT_KEY, refresh)
    window.addEventListener('storage', refresh)
    return () => {
      window.removeEventListener(RECENT_KEY, refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])
  if (!recent.length) return null
  return (
    <section
      aria-label="Recent searches"
      onMouseDown={(e) => e.preventDefault()}
      data-no-capture
      data-testid="search-recent"
      className={cn(
        'text-sm',
        compact && 'max-h-[32dvh] shrink-0 overflow-y-auto px-4 pb-2',
        !chrome && !compact && 'mt-4',
      )}
    >
      <div className={cn('flex items-center justify-between', chrome ? 'pl-2 text-on-chrome-2' : 'text-text-2')}>
        <h2 className="m-0 text-xs font-semibold tracking-[var(--tracking-caps)] uppercase">Recent</h2>
        <button
          type="button"
          aria-label="Clear recent searches"
          className="min-h-11 px-2 underline"
          onClick={(e) => {
            backToBox(e.currentTarget)
            clearRecent()
          }}
        >
          Clear
        </button>
      </div>
      <div className={compact ? 'flex flex-wrap gap-x-2' : 'flex flex-col'}>
        {recent.map((word) => (
          <button
            key={word}
            data-mask
            type="button"
            className={cn(
              'min-h-11 min-w-0 max-w-full rounded-button px-2 text-left [overflow-wrap:anywhere]',
              chrome ? 'text-on-chrome hover:bg-chrome-hover' : 'hover:bg-surface',
              compact && 'px-0',
            )}
            onClick={(e) => {
              backToBox(e.currentTarget)
              pushRecent(word)
              onPick(word)
            }}
          >
            <span className={compact ? 'block truncate rounded-pill border border-line bg-surface px-3 py-1.5' : ''}>
              {word}
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}
