// Mark done on a thread the agent marked `needs_you` (`thread.done`): what it does to the store before the relay answers, and the
// ones that wait for the socket. Without React, for the socket client.
import { ownValue, type ThreadStatusT } from '@talos-app/protocol'
import type { ClientState } from './client.ts'
import type { SocketCtx } from './socket-ctx.ts'

/** The store change that ends the `needs_you` set at `since`; none when the thread holds another status by now. */
export function endNeedsYou(
  s: Pick<ClientState, 'statuses'>,
  threadId: string,
  since: string,
  nowMs: number,
): Partial<Pick<ClientState, 'statuses'>> {
  const cur = ownValue(s.statuses, threadId)
  if (cur?.state !== 'needs_you' || Date.parse(cur.since) !== Date.parse(since)) return {}
  const idle: ThreadStatusT = { thread_id: threadId, state: 'idle', since: new Date(nowMs).toISOString() }
  return { statuses: { ...s.statuses, [threadId]: idle } }
}

/** Sends every Mark done still waiting. The caller has checked that the socket can carry it (`flushReads`). */
export function flushDone(c: Pick<SocketCtx, 'doneQueue' | 'send'>): void {
  for (const [threadId, since] of c.doneQueue) c.send({ type: 'thread.done', thread_id: threadId, since })
  c.doneQueue.clear()
}

/** The `ready` just applied is from before the relay heard these: the row must not come back for the moment until it answers. */
export function doneOnReady(c: Pick<SocketCtx, 'doneQueue' | 'set' | 'now'>): void {
  for (const [threadId, since] of c.doneQueue) c.set((s) => endNeedsYou(s, threadId, since, c.now()))
}
