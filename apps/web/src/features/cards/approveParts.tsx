// Small parts of CardView.tsx: the approve button's look and the line after a notification Approve.
import type { CardT } from '@talos-app/protocol'
import { cn } from '../../ui/cn.ts'
import { isDeleteCard } from './logic.ts'
import { revealHidden } from './util.ts'

/** The approve button's look: red on a card that deletes a job, the bronze main button on every other card. */
export function primaryLook(card: CardT, pushRight: boolean) {
  const removes = isDeleteCard(card)
  return {
    variant: removes ? ('danger' as const) : ('primary' as const),
    className: cn(pushRight && 'ml-auto', removes && 'border border-danger'),
  }
}

/** The Mac's own answer says the card was approved (only its card.update carries a resolution), and nothing since failed. */
export function macApproved(card: CardT): boolean {
  if (card.state !== 'resolved' && card.state !== 'done') return false
  return card.resolution?.action === 'primary' && card.result?.ok !== false
}

/** The one line after a notification Approve went: "Approved" and the card's title. No Undo: no card approval has one today. */
export function PushApprovedLine({ title }: { title: string }) {
  return (
    <p data-testid="push-approved" role="status" aria-live="polite" className="truncate text-sm font-medium text-text">
      Approved · {revealHidden(title)}
    </p>
  )
}
