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

/** The ids `isDeletedThread` is true for. */
export function deletedIds(config: AgentConfigT | null | undefined): ReadonlySet<string> {
  const listed = new Set(config?.threads.map((t) => t.id))
  return new Set(config?.deleted_threads?.filter((id) => !listed.has(id)))
}

/**
 * The state without the messages, cards and Inbox items of deleted threads: search on this device, the screens and the copy it
 * saves must not hold them (#2247). Every state change passes here, so neither the saved copy of a device that was off nor a late
 * frame brings them back. No open question is lost: the Mac deletes no thread that has a card waiting.
 */
export function withoutDeletedThreads(s: ClientState): ClientState {
  if (!s.config?.deleted_threads?.length) return s
  const gone = deletedIds(s.config)
  const messages = Object.entries(s.messages).filter(([id]) => !gone.has(id))
  const cards = s.cards.filter((c) => !gone.has(c.thread_id))
  const inbox = s.inbox.filter((i) => !gone.has(i.thread))
  // a part with nothing to drop stays the same object: nobody is told of it
  return {
    ...s,
    ...(messages.length < Object.keys(s.messages).length ? { messages: Object.fromEntries(messages) } : {}),
    ...(cards.length < s.cards.length ? { cards } : {}),
    ...(inbox.length < s.inbox.length ? { inbox } : {}),
  }
}
