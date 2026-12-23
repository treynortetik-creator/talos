import { useEffect, useRef } from 'react'
import { useTalosClient } from '../../lib/client.ts'

/**
 * Runs `onPutBack` when the relay puts this card back to pending: the Mac refused the decision, or never took it before the
 * relay dropped it. The page that sent the decision needs the frame itself: its own copy never left `pending` (the relay sends
 * no update when it takes a tap), so nothing in the store changes.
 *
 * A page that was offline for longer than the relay keeps frames never gets that update, only a `ready`. The relay marks a card
 * resolved before it acks a tap, so a `ready` that still lists this card as open says the same thing.
 */
export function usePutBack(cardId: string, onPutBack: () => void): void {
  const client = useTalosClient()
  const latest = useRef(onPutBack)
  latest.current = onPutBack
  useEffect(() => {
    const offUpdate = client.onFrame('card.update', (f) => {
      if (f.card_id === cardId && f.state === 'pending' && f.reason === 'resolve_rejected') latest.current()
    })
    const offReady = client.onFrame('ready', (f) => {
      if (f.open_cards?.some((c) => c.id === cardId)) latest.current()
    })
    return () => {
      offUpdate()
      offReady()
    }
  }, [client, cardId])
}
