import { type MessageT, ownValue } from '@talos-app/protocol'
import type { ClientState } from '../../lib/client.ts'

/** The cursor for older history. Unnumbered rows do not say how far back we have read. */
export function oldestSeq(list: readonly MessageT[] | undefined): number | undefined {
  let first: number | undefined
  for (const m of list ?? []) if (m.seq !== undefined && (first === undefined || m.seq < first)) first = m.seq
  return first
}

/** The highest seq the thread holds: what a "mark read" reaches, whatever sits last in the list. */
export function newestSeq(list: readonly MessageT[] | undefined): number {
  let n = 0
  for (const m of list ?? []) if (m.seq !== undefined && m.seq > n) n = m.seq
  return n
}

/**
 * The seq a "mark read" of this thread should carry. `lastSeq` is 0 on a device that has not caught up yet (a fresh
 * pairing, a long absence), and the relay only ever raises a read mark, so 0 would leave the unread in place: the relay's
 * own newest seq at the last `ready` stands in for it. While a catch-up is still coming `lastSeq` holds back, so a message
 * the thread already shows counts by its own seq. A menu takes this when it opens, not at the tap (#2337).
 */
export const readUpTo = (st: Pick<ClientState, 'lastSeq' | 'serverSeq' | 'messages'>, threadId: string): number =>
  Math.max(newestSeq(ownValue(st.messages, threadId)), st.lastSeq, st.serverSeq ?? 0)

/** What a menu keeps as it opens: how far its "mark read" goes, and the unread count that belongs to it. */
export const readPoint = (
  st: Pick<ClientState, 'lastSeq' | 'serverSeq' | 'messages' | 'unread'>,
  threadId: string,
) => ({
  upTo: readUpTo(st, threadId),
  unread: ownValue(st.unread, threadId) ?? 0,
})
