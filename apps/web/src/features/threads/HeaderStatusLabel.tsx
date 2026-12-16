import { IconHourglass } from '../../ui/icons.tsx'

/**
 * The agent's status line beside the thread name ("Busy with another task"). It is a low-priority part of the header:
 * where the column is short on room it folds to a small icon whose accessible name and tooltip carry the whole text, so
 * the thread name never gives its room to it (#1784). The column is the Shell's `@container`.
 */
export function HeaderStatusLabel({ label }: { label: string }) {
  return (
    <>
      <span
        data-testid="header-status-label"
        className="hidden min-w-0 max-w-max flex-1 truncate text-xs text-text-2 @min-[56rem]:block"
      >
        {label}
      </span>
      <span
        data-testid="header-status-icon"
        role="img"
        aria-label={label}
        title={label}
        className="inline-flex shrink-0 text-text-2 @min-[56rem]:hidden"
      >
        <IconHourglass width={16} height={16} />
      </span>
    </>
  )
}
