// The plain face of a new schedule: what, when and where it posts. Display only: what the card binds and signs is untouched, and
// everything left off the face is one press away, under Details.
import { type CardT, runsInSession, SCHEDULE_FULL_WARNING, ScheduleCardPayload } from '@talos-app/protocol'
import { CardBody } from './CardBody.tsx'
import { DestinationRows, FactRow } from './CardDestination.tsx'
import { revealHidden } from './util.ts'

const WHAT_MAX = 200

type Face = {
  what: string
  /** `what` is only the first line. */
  more: boolean
  when: string
  posts: string
  /** It works by itself, with nobody watching: `what` is the whole text, and the card's warning stands under it. */
  alone: boolean
}

/**
 * What the face says, or null when the card keeps its full look: any other change, a job kept to a list of tools (the list is what
 * the owner agrees to), one that remembers between runs, one with settings of its own (meta), one made switched off, text with
 * hidden characters, and a card too long to show whole.
 */
export function plainSchedule(card: CardT): Face | null {
  if (card.kind !== 'schedule' || card.fields.length > 0) return null
  const change = ScheduleCardPayload.safeParse(card.payload).data?.change
  if (change?.op !== 'create') return null
  const { draft } = change
  const alone = !runsInSession(draft)
  if (alone && (draft.permissions !== 'full' || !card.warning)) return null
  if (!draft.enabled || draft.memory || draft.meta) return null
  if (revealHidden(card.body ?? '') !== (card.body ?? '')) return null
  const value = (...labels: string[]) => card.destination.find((d) => labels.includes(d.label))?.value
  const when = value('Runs', 'When')
  const posts = value('Posts to')
  const text = draft.prompt.trim()
  const line = (text.split('\n')[0] ?? '').trim()
  if (!when || !posts || !line) return null
  if (alone) return { what: text, more: false, when, posts, alone }
  const what = line.length > WHAT_MAX ? `${line.slice(0, WHAT_MAX - 1).trimEnd()}…` : line
  return { what, more: what !== text, when, posts, alone }
}

export function ScheduleFace({ card, face }: { card: CardT; face: Face }) {
  const rows = [
    ['What', face.more ? `${face.what} (all of it is in Details)` : face.what],
    ['When', face.when],
    ['Posts to', face.posts],
  ] as const
  return (
    <>
      <dl className="mt-2 space-y-1 text-sm" data-testid="schedule-face">
        {rows.map(([label, value]) => (
          <FactRow key={label} card={card} label={label}>
            <dd className="min-w-0 flex-1 whitespace-pre-wrap break-words text-text">
              <bdi>{revealHidden(value)}</bdi>
            </dd>
          </FactRow>
        ))}
      </dl>
      {face.alone ? null : <p className="mt-2 text-sm text-text-2">Runs by itself, also when you are away.</p>}
    </>
  )
}

/** What the face left out, first under Details. */
export function ScheduleRest({ card }: { card: CardT }) {
  return (
    <div className="mb-2">
      <DestinationRows card={card} />
      <div className="mt-2 border-t border-line pt-2">
        <CardBody text={card.body ?? ''} markdown={false} />
      </div>
    </div>
  )
}

/** The warning in plain words. The card keeps the words it was signed with. */
export const shownWarning = (warning: string): string =>
  warning === SCHEDULE_FULL_WARNING
    ? 'This job works by itself and does not ask you first. It can do anything on this Mac that you can.'
    : warning
