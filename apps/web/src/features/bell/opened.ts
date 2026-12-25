// When a thread counts as opened, so that the bell's notices about it can leave. What was written after the notice and has been
// read, on any device, says so (the read mark is shared); a thread opened here says so by itself.
import { ownValue } from '@talos-app/protocol'
import type { ClientState, useTalosClient } from '../../lib/client.ts'
import { getThreadSessionsController } from '../thread-sessions/store.ts'
import { saysNothing, stuckKey, stuckSince } from './lines.ts'
import { markThreadSeen } from './store.ts'

export const threadOpened =
  (s: Pick<ClientState, 'messages' | 'readUpto'>, seen: Readonly<Record<string, number>>) =>
  (threadId: string, sinceMs: number): boolean => {
    if ((ownValue(seen, threadId) ?? 0) >= sinceMs) return true
    const read = ownValue(s.readUpto ?? {}, threadId) ?? 0
    return (ownValue(s.messages, threadId) ?? []).some(
      (m) => m.seq !== undefined && m.seq <= read && Date.parse(m.created_at) >= sinceMs,
    )
  }

/** The thread is on screen. A mark that says it waits, but not for what, has done its work: it ends on every device. */
export function noteThreadOpened(client: ReturnType<typeof useTalosClient>, threadId: string): void {
  const s = client.store.getState()
  markThreadSeen(threadId, Date.now() + (s.clockOffset ?? 0))
  const stuck = stuckSince(getThreadSessionsController(client).store.getState().status, threadId)
  if (stuck !== undefined) markThreadSeen(stuckKey(threadId), Date.parse(stuck))
  const status = ownValue(s.statuses, threadId)
  if (status?.state === 'needs_you' && saysNothing(status.label)) client.markThreadDone(threadId, status.since)
}
