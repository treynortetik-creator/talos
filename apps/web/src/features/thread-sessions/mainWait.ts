// Main's own wait for the owner (a sign-in, its usage limit, a prompt at the Mac), from `workers.status` `main_needs_you`: Main has
// no row in `threads[]`, so Home, the nav badge and the Mac companion read it here. The words are the ones a thread's session uses.
import {
  type CardT,
  type Host,
  isMainWaitCard,
  type SessionStateT,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { useMemo } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { useHost } from '../../lib/hostWords.ts'
import { useShownConnection, useShownMacOnline } from '../../lib/linkShown.ts'
import { awaitsOwner } from '../cards/logic.ts'
import { useRelayNow } from '../cards/util.ts'
import { useSessionController } from '../session/store.ts'
import { useWorkersStatus } from './store.ts'
import { soonestReset } from './useSessionWords.ts'
import { sessionWords } from './words.ts'

/** `thread_id`: where Main answers, so where its row opens. `kind`: the wait's own name. `label`: what it waits for, in one line. */
export type MainWait = { thread_id: string; since: string; kind: string; label: string }

/** Main's wait as it is now, or undefined: none, or the page or the Mac is out of touch (an old wait never reads as now). */
export function mainWaitOf(i: {
  status: WorkersStatusT | undefined
  /** This page is connected to the server. */
  connected: boolean
  /** The Mac's bridge is connected to the server. */
  macOnline: boolean
  /** The relay's clock. */
  now: number
  host: Host | null
  defaultThread?: string | undefined
  /** Main's own `session.state`, for the "about" reset when the usage-limit screen named none. */
  mainState?: SessionStateT | undefined
}): MainWait | undefined {
  const needs = i.status?.main_needs_you
  if (!needs || !i.connected || !i.macOnline || !i.status?.supervisor_online) return undefined
  const thread_id = i.defaultThread ?? 'general'
  const words = sessionWords({
    item: { thread_id, state: 'live', needs_you: needs },
    now: i.now,
    supervisorOnline: true,
    aboutResetsAt: soonestReset(i.mainState, i.now),
    host: i.host,
  })
  return { thread_id, since: needs.since, kind: needs.kind, label: words.short }
}

/**
 * The thread the wait's row stands for, or undefined when it has no row of its own: a card for that same prompt already counts it.
 * Any other card in the thread hides nothing. `now` is the relay's clock.
 */
export function mainWaitThread(
  wait: MainWait | undefined,
  threads: readonly ThreadT[],
  cards: readonly CardT[],
  now: number,
): ThreadT | undefined {
  if (!wait || cards.some((c) => isMainWaitCard(c, wait) && awaitsOwner(c, now))) return undefined
  return threads.find((t) => t.id === wait.thread_id)
}

export function useMainWait(): MainWait | undefined {
  const status = useWorkersStatus()
  const connected = useShownConnection() === 'online' // what the screen shows: a short drop must not take the row away and bring it back
  const macOnline = useShownMacOnline()
  const defaultThread = useTalos((s) => s.config?.default_thread)
  const mainState = useStore(useSessionController().store, (s) => s.state)
  const now = useRelayNow(30_000)
  const host = useHost()
  return useMemo(
    () => mainWaitOf({ status, connected, macOnline, now, host, defaultThread, mainState }),
    [status, connected, macOnline, now, host, defaultThread, mainState],
  )
}
