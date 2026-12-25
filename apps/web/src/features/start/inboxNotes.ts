// The Inbox has no row in any list. Notices of an older Mac, a script's messages and an answer written there would be out of
// sight, so the bell lists them until the Inbox is opened (bell/news.ts). Events from connected apps
// are not counted: the agent says which of them matter.
import { ownValue } from '@talos-app/protocol'
import type { ClientState } from '../../lib/client.ts'
import { isoMs } from '../../lib/lastUsed.ts'

/**
 * How many of its messages nobody has read. The read mark decides, not the unread number: the relay stops counting a row it no
 * longer holds, and a notice must not go away unread. Nor does a mark reach the relay for such a row, so for those `openedAt`,
 * when the Inbox was last open here (relay time), says that they were read.
 */
export function inboxNotes(s: Pick<ClientState, 'messages' | 'unread' | 'readUpto' | 'config'>, openedAt = 0): number {
  if (s.config?.default_thread === 'inbox') return 0
  const read = ownValue(s.readUpto ?? {}, 'inbox') ?? 0
  const unread = s.unread.inbox ?? 0
  const rows = (s.messages.inbox ?? []).filter(
    (m) => m.author !== 'owner' && (m.seq ?? 0) > read && isoMs(m.created_at) > openedAt,
  )
  // an older relay says no read mark: then only its number tells
  if (unread > 0 || !s.readUpto) return Math.min(unread, rows.length)
  return rows.length
}

/** Unread is there and no row says of what (a new or cleared device is sent no old rows): they have to be asked for. */
export const inboxUnknown = (s: Pick<ClientState, 'messages' | 'unread' | 'config'>): boolean =>
  (s.unread.inbox ?? 0) > 0 && s.config?.default_thread !== 'inbox' && !s.messages.inbox?.length
