// The terminal screen's header: the title and status line, Watch only (a type view) and Close. On a phone in a type or shell view it is
// one compact row, about 44 px.
import { Button } from '../../../ui/button.tsx'
import { cn } from '../../../ui/cn.ts'
import { TERM_WORDS } from './words.ts'

export function TermHeader({
  compact,
  accent,
  title,
  status,
  onWatchOnly,
  onClose,
}: {
  compact: boolean
  /** The coloured top bar: amber for typing into the agent's pane, red for a shell on the Mac; none for a read-only view. */
  accent: 'type' | 'shell' | null
  title: string
  status: string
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
        'flex shrink-0 items-center gap-2 border-b border-line bg-surface px-3',
        compact ? 'min-h-11' : 'py-2',
        accent && (accent === 'shell' ? 'border-t-4 border-t-danger' : 'border-t-4 border-t-warn'),
      )}
    >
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
