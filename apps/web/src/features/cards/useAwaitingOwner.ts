import type { CardT } from '@talos-app/protocol'
import { useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { cardBackAt, useLocalSnoozed } from '../home/snooze.ts'
import { awaitsOwner } from './logic.ts'
import { useRelayNow } from './util.ts'

/**
 * Cards that need the owner right now, on the same 30 s clock Home uses, so the badge, sidebar, tab title,
 * thread pill and Home agree even as cards expire. On the relay's clock, which is the one a card's expiry is written
 * in. Optionally limited to one thread.
 */
export function useAwaitingOwner(threadId?: string): readonly CardT[] {
  const cards = useTalos((s) => s.cards)
  const now = useRelayNow(30_000)
  return useMemo(
    () => cards.filter((c) => (threadId === undefined || c.thread_id === threadId) && awaitsOwner(c, now)),
    [cards, threadId, now],
  )
}

/** Those of a thread the owner has not snoozed: what a "Needs you" mark says, as the bell counts it. */
export function useNeedsYouCards(threadId: string): readonly CardT[] {
  const cards = useAwaitingOwner(threadId)
  const snoozed = useLocalSnoozed()
  const relayNow = useRelayNow(30_000)
  const offset = useTalos((s) => s.clockOffset ?? 0)
  return cards.filter((c) => cardBackAt(snoozed, c, relayNow - offset, relayNow) === undefined)
}
