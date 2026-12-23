// The one line for an owner who opened a card that is gone (a notification tapped after the card was answered elsewhere).
// /card/:id redirects to the start page with the card's id in the navigation state; it is drawn on the main thread, or on the
// thread list when there is no main thread.
import { useEffect, useState } from 'react'
import { useInRouterContext, useLocation, useNavigate } from 'react-router'
import { announce, cancelAnnouncement } from '../../lib/announce.ts'
import { ANNOUNCE, SOURCE } from '../../lib/announceText.ts'
import { useTalos } from '../../lib/client.ts'
import { needsOwnerNow } from '../cards/logic.ts'
import { useRelayNow } from '../cards/util.ts'

type CardGoneState = { cardGone: string }

/** The navigation state that says which card was gone. */
export const cardGoneState = (cardId: string): CardGoneState => ({ cardGone: cardId })

const goneIdOf = (state: unknown): string | null => {
  const id = (state as Partial<CardGoneState> | null)?.cardGone
  return typeof id === 'string' ? id : null
}

/** Nothing outside a router, like NavScope: a screen can render on its own. */
export function CardGoneNotice() {
  return useInRouterContext() ? <Notice /> : null
}

function Notice() {
  const location = useLocation()
  const navigate = useNavigate()
  const [id] = useState(() => goneIdOf(location.state))
  // Said once: the browser keeps an entry's state over a reload and over Back, so it is dropped as soon as it is read.
  useEffect(() => {
    if (goneIdOf(location.state) !== null) navigate(location, { replace: true, state: null })
  }, [location, navigate])
  // The catch-up after `ready` can still bring the card in. Only one that waits on the owner makes these words untrue: a card
  // answered elsewhere comes in too, already ended, and that is the very card they are about.
  const relayNow = useRelayNow()
  const waiting = useTalos((s) => s.cards.some((c) => c.id === id && needsOwnerNow(c, relayNow)))
  const show = id !== null && !waiting
  // The line appears already filled, which a screen reader skips: the announcer says it instead (so it has no live role).
  useEffect(() => {
    if (!show) return
    announce(ANNOUNCE.cardGone, SOURCE.cardGone)
    return () => cancelAnnouncement(SOURCE.cardGone)
  }, [show])
  if (!show) return null
  return (
    <p data-testid="card-gone" className="m-0 bg-surface-2 px-4 py-2.5 text-sm">
      {ANNOUNCE.cardGone}
    </p>
  )
}
