import type { AgentConfigT } from '@talos-app/protocol'
import type { ClientState } from './client.ts'

type UnreadCounts = Record<string, number>

// The counts are immutable. Tag this particular update without including the tag in the state or its saved snapshot.
const quietUpdates = new WeakSet<UnreadCounts>()

export function quietUnread(unread: UnreadCounts): UnreadCounts {
  quietUpdates.add(unread)
  return unread
}

export const isQuietUnread = (unread: UnreadCounts): boolean => quietUpdates.has(unread)

/** The owner deleted this thread: the Mac's config says so and no longer lists it. No screen can clear its unread. */
export const isDeletedThread = (config: AgentConfigT | null | undefined, threadId: string): boolean =>
  config?.deleted_threads?.includes(threadId) === true && !config.threads.some((t) => t.id === threadId)

/** The counts without those of deleted threads, as the relay keeps them; the same object when there is nothing to drop. */
export function withoutDeleted(unread: UnreadCounts, config: AgentConfigT | null | undefined): UnreadCounts {
  const kept = Object.entries(unread).filter(([id]) => !isDeletedThread(config, id))
  return kept.length === Object.keys(unread).length ? unread : quietUnread(Object.fromEntries(kept))
}

/**
 * The state without the messages of deleted threads: search on this device, and the copy it saves, must not hold them (#2247).
 * Every state change passes here, so neither the saved copy of a device that was off nor a late frame brings them back.
 */
export function withoutDeletedMessages(s: ClientState): ClientState {
  if (!s.config?.deleted_threads?.length) return s
  const kept = Object.entries(s.messages).filter(([id]) => !isDeletedThread(s.config, id))
  return kept.length === Object.keys(s.messages).length ? s : { ...s, messages: Object.fromEntries(kept) }
}
