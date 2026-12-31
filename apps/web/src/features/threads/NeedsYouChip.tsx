// The count of cards waiting on the owner in this thread, as a small chip in the thread's header. It takes no row of its own;
// tapping it scrolls to the first such card. The negative margin lets its 44 px tap area overlap the header's padding, so
// the header never grows.

import { StatusDot } from '../../ui/StatusDot.tsx'
import { useNeedsYouCards } from '../cards/useAwaitingOwner.ts'
import { showFolded } from './cardsFold.tsx'
import { markOwnerScroll } from './ownerScroll.ts'

/** Focus the card itself, never an approval button. The wrapper is present even while the card loads. */
export function focusCard(row: HTMLElement) {
  const at = document.activeElement
  if (row.contains(at) || (at instanceof HTMLTextAreaElement && at.value)) return // never out of a text being written
  const card = row.querySelector('article') ?? row
  card.tabIndex = -1
  card.focus({ preventScroll: true })
}

/**
 * Brings a card of the thread timeline into view, its top just under the top of the conversation (its scroll margin).
 * Top, not middle: until its code has loaded a card is a short placeholder that then grows downward; from the top it grows
 * into the space below it. Instant, not smooth: the timeline follows the bottom until a scroll event says the view has left
 * the end, and a smooth scroll starts near the end, so growing content would pull the view back down.
 */
export function scrollToCard(cardId: string | undefined) {
  if (!cardId) return
  if (showFolded(cardId)) return
  markOwnerScroll()
  const row = document.getElementById(`card-${cardId}`)
  if (!row) return
  row.scrollIntoView({ block: 'start' })
  // a tap leaves the focus in the message box, and the phone's keyboard open
  if (!document.activeElement?.matches('textarea, input')) focusCard(row)
}

export function NeedsYouChip({ threadId }: { threadId: string }) {
  const pending = useNeedsYouCards(threadId)
  // the Inbox shows its cards above the conversation, so it has nothing to scroll to
  if (pending.length === 0 || threadId === 'inbox') return null
  const n = pending.length
  return (
    <button
      type="button"
      data-testid="needs-you-chip"
      aria-label={`${n} ${n === 1 ? 'needs' : 'need'} you, show the first`}
      onClick={() => scrollToCard(pending[0]?.id)}
      className="-my-2 grid min-h-11 min-w-11 shrink-0 place-items-center rounded-pill"
    >
      <span className="inline-flex items-center gap-1 rounded-pill border border-line bg-surface px-2 py-0.5 text-xs font-medium leading-tight text-text">
        <StatusDot shape="solid" size={8} className="text-warn" />
        {n}
      </span>
    </button>
  )
}
