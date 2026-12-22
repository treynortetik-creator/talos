import type { AgentConfigT } from '@talos-app/protocol'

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
