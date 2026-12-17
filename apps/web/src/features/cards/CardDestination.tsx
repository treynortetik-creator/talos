// The destination rows of a card (To / Posts to / As ...), with a schedule card's time and runner put in plain words.
// Moved out of CardView.tsx so that file stays under its size limit.
import { type CardT, ScheduleCardPayload } from '@talos-app/protocol'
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

export function DestinationRows({ card }: { card: CardT }) {
  if (card.destination.length === 0) return null
  // "To" fits 3rem; a schedule card's "Proposed by" and "Posts to" need more room (the label overran its value)
  const wide = card.destination.some((d) => revealHidden(d.label).length > 5)
  return (
    <dl className="mt-2 space-y-1 text-sm">
      {card.destination.map((d) => (
        <div key={`${d.label}:${d.value}`} className="flex gap-3">
          <dt
            className={cn(
              wide ? 'w-24' : 'w-12',
              'shrink-0 pt-0.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2 [overflow-wrap:anywhere]',
            )}
          >
            {revealHidden(d.label)}
          </dt>
          <dd className="min-w-0 break-words text-text">
            <bdi>{revealHidden(destinationText(card, d))}</bdi>
          </dd>
        </div>
      ))}
    </dl>
  )
}
