// The one place Home's model is built for the screen. The Needs-you tab, the nav badge, the sidebar, the phone header and
// the tab title all read `needsYouCount` from here, so they cannot disagree about how many things wait on the owner.
import { useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useHost } from '../../lib/hostWords.ts'
import { useShownConnection, useShownMacOnline } from '../../lib/linkShown.ts'
import { useNowTick } from '../agents/useNowTick.ts'
import { useMainWait } from '../thread-sessions/mainWait.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { buildHome, type HomeModel } from './groups.ts'
import { useLocalSnoozed } from './snooze.ts'

/** What Home's model is built from. The bell builds from the same, so the two read one picture. */
export function useHomeInput() {
  // the one shared 30 s clock, so the tab and the badge turn over together; card expiry is on the relay's clock
  const now = useNowTick(false)
  const relayNow = now + useTalos((s) => s.clockOffset ?? 0)
  // what the screen shows, not the raw link: a short drop must not make a row jump to Ready and back (no flashing)
  const connection = useShownConnection()
  const bridgeOnline = useShownMacOnline()
  const presence = useMemo(() => ({ bridge_online: bridgeOnline, last_seen: null, queue_depth: 0 }), [bridgeOnline])
  const cards = useTalos((s) => s.cards)
  const threads = useTalos((s) => s.threads)
  const statuses = useTalos((s) => s.statuses)
  const unread = useTalos((s) => s.unread)
  const inbox = useTalos((s) => s.inbox)
  const workers = useWorkersStatus()
  const host = useHost()
  const mainWait = useMainWait()
  const localSnoozed = useLocalSnoozed()
  const input = useMemo(
    () => ({ cards, threads, statuses, unread, inbox, workers, connection, presence }),
    [cards, threads, statuses, unread, inbox, workers, connection, presence],
  )
  return { input, now, relayNow, localSnoozed, host, mainWait }
}

export function useHomeModel(): {
  model: HomeModel
  now: number
  relayNow: number
  localSnoozed: ReadonlyMap<string, number>
} {
  const { input, now, relayNow, localSnoozed, host, mainWait } = useHomeInput()
  const model = useMemo(
    () => buildHome(input, { nowMs: now, cardNowMs: relayNow, localSnoozed, host, mainWait }),
    [input, now, relayNow, localSnoozed, host, mainWait],
  )
  return { model, now, relayNow, localSnoozed }
}

/** How many things wait on the owner (cards and waiting threads, local snoozes left out): the number in the tab's title. */
export function useNeedsYouCount(): number {
  return useHomeModel().model.needsYouCount
}
