// The one place Home's model is built for the screen. The Needs-you tab, the nav badge, the sidebar, the phone header and
// the tab title all read `needsYouCount` from here, so they cannot disagree about how many things wait on the owner.
import { useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useHost } from '../../lib/hostWords.ts'
import { useShownConnection, useShownMacOnline } from '../../lib/linkShown.ts'
import { useNowTick } from '../agents/useNowTick.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { buildHome, type HomeModel } from './groups.ts'
import { useLocalSnoozed } from './snooze.ts'

export function useHomeModel(): {
  model: HomeModel
  now: number
  relayNow: number
  localSnoozed: ReadonlyMap<string, number>
} {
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
  const timeZone = useTalos((s) => s.config?.timezone ?? 'UTC')
  const workers = useWorkersStatus()
  const host = useHost()
  const localSnoozed = useLocalSnoozed()
  const model = useMemo(
    () =>
      buildHome(
        { cards, threads, statuses, unread, inbox, workers, connection, presence },
        { nowMs: now, cardNowMs: relayNow, timeZone, localSnoozed, host },
      ),
    [
      cards,
      threads,
      statuses,
      unread,
      inbox,
      workers,
      connection,
      presence,
      now,
      relayNow,
      timeZone,
      localSnoozed,
      host,
    ],
  )
  return { model, now, relayNow, localSnoozed }
}

export function useNeedsYouCount(): number {
  return useHomeModel().model.needsYouCount
}
