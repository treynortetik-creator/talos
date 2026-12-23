// The fact rows of a card: its destinations (To / Posts to / As ...), with a schedule card's time and runner put in plain words.
// Moved out of CardView.tsx so that file stays under its size limit.
import { type CardT, ScheduleCardPayload } from '@talos-app/protocol'
import type { ReactNode } from 'react'
import { cn } from '../../ui/cn.ts'
import { dateTimeLabel } from '../schedules/logic.ts'
import { revealHidden } from './util.ts'

/** Display only (the bound text is untouched): a schedule card's ISO "Next" in plain words, and "As" that follows the runner. */
function destinationText(card: CardT, d: { label: string; value: string }): string {
  if (card.kind !== 'schedule') return d.value
  if (d.label === 'Next' && /^\d{4}-\d\d-\d\dT/.test(d.value)) {
    const tz = ScheduleCardPayload.safeParse(card.payload).data?.preview.tz
    if (tz && !Number.isNaN(Date.parse(d.value)))
      return dateTimeLabel(d.value, tz, Intl.DateTimeFormat().resolvedOptions().timeZone)
  }
  if (
    d.label === 'As' &&
    d.value.startsWith('Full permissions') &&
    card.destination.some((x) => x.label === 'Where' && /live session/.test(x.value))
  )
    return 'As your live agent (its permissions)'
  return d.value
}

/** One fact of a card, its label beside it. Destinations and fields share it, so every value on a card starts at the same place. */
export function FactRow({
  card,
  label,
  stacked = false,
  children,
}: {
  card: CardT
  label: string
  /** On a phone, the value goes under its label. */
  stacked?: boolean | undefined
  children: ReactNode
}) {
  // An agent picks a field's label, so a card with fields always gets the wide column. Without fields, "To" and "From" fit 3rem;
  // "Where" is 48.4 px in Inter and broke in two there, and "Posts to" needs more room still.
  const wide = card.fields.length > 0 || card.destination.some((d) => revealHidden(d.label).length > 4)
  return (
    <div className={cn('flex', stacked ? 'flex-col gap-1 sm:flex-row sm:gap-3' : 'gap-3')}>
      <dt
        className={cn(
          wide ? 'w-24' : 'w-12',
          'shrink-0 pt-0.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2 [overflow-wrap:anywhere]',
        )}
      >
        {revealHidden(label)}
      </dt>
      {children}
    </div>
  )
}

export function DestinationRows({ card }: { card: CardT }) {
  if (card.destination.length === 0) return null
  return (
    <dl className="mt-2 space-y-1 text-sm">
      {card.destination.map((d) => (
        <FactRow key={`${d.label}:${d.value}`} card={card} label={d.label}>
          <dd className="min-w-0 flex-1 break-words text-text">
            <bdi>{revealHidden(destinationText(card, d))}</bdi>
          </dd>
        </FactRow>
      ))}
    </dl>
  )
}
