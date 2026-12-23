/** The heading above the first row of a day. */
export function DayLine({ day }: { day: string }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
      {day}
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
    </div>
  )
}

/** The line above the first message that was unread when the thread opened. */
export function UnreadLine() {
  return (
    <div
      id="unread-marker"
      data-testid="unread-marker"
      className="flex items-center gap-3 px-4 py-2 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-accent" />
      New messages
      <span aria-hidden="true" className="h-px flex-1 bg-accent" />
    </div>
  )
}
