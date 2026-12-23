// The card's "More" menu: a toggle button and its items (moved out of CardView.tsx to keep it under the size budget).
import { type ReactNode, useEffect, useId, useRef } from 'react'
import { Button } from '../../ui/index.ts'

export function OverflowMenu({
  title,
  open,
  onToggle,
  onClose,
  children,
}: {
  /** The card's title: the button says whose actions these are. */
  title: string
  open: boolean
  onToggle: () => void
  onClose: () => void
  children: ReactNode
}) {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  // A press anywhere outside this menu (another card's More included) dismisses it, so only one menu is open.
  useEffect(() => {
    if (!open) return
    const away = (e: Event) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) onClose()
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open, onClose])
  return (
    // the 44 px button is centred on the title's first line (28 px) and adds no height under it
    <div className="relative -my-2" ref={root}>
      <Button
        variant="ghost"
        aria-label={`More actions for ${title}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose()
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
      >
        …
      </Button>
      {open ? (
        <div
          id={id}
          role="menu"
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose()
          }}
          className="absolute right-0 z-10 mt-1 min-w-48 rounded-card border border-line bg-surface p-1 shadow-[var(--inset-highlight)]"
        >
          {children}
        </div>
      ) : null}
    </div>
  )
}

export function MenuItem({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      className="flex min-h-11 w-full items-center rounded-button px-3 text-left text-sm text-text hover:bg-surface-2"
      onClick={onClick}
    >
      {children}
    </button>
  )
}
