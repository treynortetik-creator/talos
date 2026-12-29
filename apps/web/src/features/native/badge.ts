// The iPhone app's icon badge while signed in: open cards, threads that wait on the owner without one, and unread (archived
// threads and threads set to off left out of the unread); it clears on sign-out. The relay sets the same number in each push;
// this keeps it right between pushes (a card resolved on the Mac, a thread read, a sign-in done). Owner call O21; the one
// function is `badgeCount` in the protocol package.
import { badgeCount, type WorkersStatusT } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'
import { shownLinkAt } from '../../lib/linkShown.ts'
import { nativePushAvailable, setNativeBadge } from '../../lib/nativePush.ts'
import { useSession } from '../auth/session.ts'
import { getThreadSessionsController } from '../thread-sessions/store.ts'

type State = ReturnType<TalosClient['store']['getState']>

/**
 * What is waiting on the owner: the one number every badge uses (iPhone icon, web app badge), computed by the same
 * `badgeCount` the relay puts in each push, so the icon does not jump when a push lands. `workers` is the last
 * `workers.status`; `macOnline` is what the screen shows, the raw presence when it is not given.
 */
export function appBadgeCount(
  s: Pick<State, 'cards' | 'unread' | 'threads'> &
    Partial<Pick<State, 'statuses' | 'presence' | 'config'>> & {
      workers?: WorkersStatusT | undefined
      macOnline?: boolean
    },
  nowMs: number,
): number {
  return badgeCount(
    {
      cards: s.cards,
      unread: s.unread,
      threads: s.threads,
      statuses: s.statuses ?? {},
      workers: s.workers,
      default_thread: s.config?.default_thread,
      mac_online: s.macOnline ?? s.presence?.bridge_online === true,
    },
    nowMs,
  )
}

export type BadgeSource = {
  /**
   * The icon's number now. Undefined when it reads 0 but the frame of the newest snapshot has not reached the session store
   * yet: that 0 would wipe a right number for a moment, so wait for `onChange`.
   */
  count(nowMs: number): number | undefined
  stop(): void
}

/**
 * The number for both icons, from the client's store, the sessions' waits (`workers.status`) and what the screen says of the
 * Mac: a short drop of the Mac moves neither Home nor the icon. This device losing its own link does not lower the number:
 * the relay still counts those waits, and it speaks for the icon while the app is away. `onChange` runs when anything but the
 * client's store moved.
 */
export function badgeSource(client: TalosClient, onChange: () => void): BadgeSource {
  // a bare store (no socket) has no frames to hear
  const hears = typeof client.onFrame === 'function'
  const sessions = hears ? getThreadSessionsController(client) : null
  const stopSessions = sessions?.start()
  // `ready` reaches the client's store before the frame listeners, the sessions' store among them
  let heardReady = client.store.getState().readySeq
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const settle = () => {
    if (stopped) return
    heardReady = client.store.getState().readySeq
    onChange()
  }
  const offs = sessions ? [sessions.store.subscribe(onChange), client.onFrame('ready', settle)] : []
  return {
    count(nowMs) {
      const s = client.store.getState()
      // the grace is kept by the wall clock, shared with the screens; when it ends the number is worked out again
      const link = shownLinkAt(client.store, Date.now())
      if (timer) clearTimeout(timer)
      timer = null
      if (link.recheckMs !== null && !stopped)
        timer = setTimeout(() => {
          timer = null
          onChange()
        }, link.recheckMs)
      const n = appBadgeCount({ ...s, workers: sessions?.store.getState().status, macOnline: link.macOnline }, nowMs)
      if (n > 0 || !hears || s.readySeq === heardReady) return n
      queueMicrotask(settle) // the listeners run in the same turn; also for a store that was set with no frame
      return undefined
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
      for (const off of offs) off()
      stopSessions?.()
    },
  }
}

export function startNativeBadge(client: TalosClient, scope: unknown = globalThis, now: () => number = Date.now) {
  if (!nativePushAvailable(scope)) return () => {}
  let last = -1
  const sync = () => {
    const status = useSession.getState().status
    const state = client.store.getState()
    // Until the session is known and the first snapshot has landed, the empty store would read as 0 and wipe a badge that
    // is showing real unread work (and keep it wiped while the relay is unreachable). Only an explicit sign-out clears.
    if (status === 'authed' ? state.readySeq === undefined : status !== 'anon') return
    const count = status === 'authed' ? source.count(now() + (state.clockOffset ?? 0)) : 0
    if (count === undefined || count === last) return
    last = count
    setNativeBadge(count, scope)
  }
  const source = badgeSource(client, sync)
  // iOS applies `aps.badge` while the page is suspended, so what Apple last set can differ from `last`. Coming back to the
  // front, send the number again whatever it was.
  const onVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    last = -1
    sync()
  }
  sync()
  const offStore = client.store.subscribe(sync)
  const offSession = useSession.subscribe(sync)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
  return () => {
    source.stop()
    offStore()
    offSession()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
  }
}
