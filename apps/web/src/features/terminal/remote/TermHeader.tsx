// The terminal screen's header: the way out (where no sidebar is in view), the title and status line, Watch only (a type view) and Close,
// which goes back to the cards. On a phone in a type or shell view it is one compact row, about 44 px. The cards have a phone's page top.
import { Button } from '../../../ui/button.tsx'
import { cn } from '../../../ui/cn.ts'
import { IconBack } from '../../../ui/icons.tsx'
import { phoneHeaderHeight } from '../../phone/PhoneHeader.tsx'
import { TERM_WORDS } from './words.ts'

function BackButton({ onBack, className }: { onBack: () => void; className: string }) {
  return (
    <button
      type="button"
      aria-label="Back"
      data-testid="terminal-back"
      onClick={onBack}
      className={cn('grid size-[44px] shrink-0 place-items-center rounded-pill', className)}
    >
      <IconBack />
    </button>
  )
}

/** The top of the cards on a phone. */
export function TermTop({ onBack }: { onBack: () => void }) {
  return (
    <header
      className={cn('frieze flex shrink-0 items-center px-0.5 pt-[env(safe-area-inset-top)]', phoneHeaderHeight(null))}
    >
      <BackButton onBack={onBack} className="hover:bg-chrome-hover" />
      <h1 className="m-0 min-w-0 truncate pl-0.5 font-display text-base font-semibold leading-tight">
        {TERM_WORDS.title}
      </h1>
    </header>
  )
}

export function TermHeader({
  compact,
  accent,
  title,
  status,
  onBack,
  onWatchOnly,
  onClose,
}: {
  compact: boolean
  /** The coloured top bar: amber for typing into the agent's pane, red for a shell on the Mac; none for a read-only view. */
  accent: 'type' | 'shell' | null
  title: string
  status: string
  /** Out of the terminal; null where the sidebar is the way out. */
  onBack: (() => void) | null
  /** Null when there is no Watch only button. */
  onWatchOnly: (() => void) | null
  onClose(): void
}) {
  // a touch target is at least 44 px tall (Button's own min-h-11), however compact the row
  const small = compact ? 'px-3 text-xs' : undefined
  return (
    <header
      data-testid="terminal-bar"
      className={cn(
        'flex shrink-0 items-center border-b border-line bg-surface',
        onBack ? 'gap-1 pr-2 pl-0.5' : 'gap-2 px-3',
        // the clock and the camera of a phone stand over the top of the page
        compact ? 'min-h-11 pt-[env(safe-area-inset-top)]' : 'pt-[calc(0.5rem+env(safe-area-inset-top))] pb-2',
        accent && (accent === 'shell' ? 'border-t-4 border-t-danger' : 'border-t-4 border-t-warn'),
      )}
    >
      {onBack && <BackButton onBack={onBack} className="text-text hover:bg-surface-2" />}
      <div className="min-w-0 flex-1">
        <h1 className={cn('truncate font-semibold text-text', compact ? 'text-sm leading-tight' : 'text-md')}>
          {title}
        </h1>
        <p
          data-testid="terminal-status"
          className={cn('truncate text-text-2', compact ? 'text-[11px] leading-tight' : 'text-xs')}
        >
          {status}
        </p>
      </div>
      {onWatchOnly && (
        <Button variant="outline" data-testid="terminal-watch-only" className={small} onClick={onWatchOnly}>
          {TERM_WORDS.watchOnly}
        </Button>
      )}
      <Button variant="outline" data-testid="terminal-close" className={small} onClick={onClose}>
        {TERM_WORDS.close}
      </Button>
    </header>
  )
}
