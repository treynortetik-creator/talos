// What Snooze and Mark done do to a waiting row. Shared by Home's menu and the bell, so the rules cannot differ.
import type { useTalosClient } from '../../lib/client.ts'
import { readPoint } from '../threads/readSeq.ts'
import type { HomeRow } from './groups.ts'

export function markThreadHandled(
  client: ReturnType<typeof useTalosClient>,
  row: Extract<HomeRow, { kind: 'thread' }>,
  /**
   * What the thread held at the tap, given by a caller that sends later: what arrived in between stays unread. Home holds
   * the thread list, not its messages, so the seq the relay reported stands in when none are loaded.
   */
  { upTo, unread }: { upTo: number; unread: number } = readPoint(client.store.getState(), row.thread.id),
): void {
  // a mark of 0 would clear the badge here and let the next `ready` put it back, so with nothing known nothing is sent
  if (upTo > 0) client.markThreadRead(row.thread.id, upTo, { unreadThen: unread })
  // the row's own status, as the owner saw it: a mark the agent set while this menu was open stays
  if (row.status?.state === 'needs_you') client.markThreadDone(row.thread.id, row.status.since)
}
