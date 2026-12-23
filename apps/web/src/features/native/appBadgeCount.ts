// The app's side of the one icon number, with no screen or plugin code, so anything can work it out.
import { badgeCount, type WorkersStatusT } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'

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
