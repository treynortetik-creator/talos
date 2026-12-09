type UnreadCounts = Record<string, number>

// The counts are immutable. Tag this particular update without including the tag in the state or its saved snapshot.
const quietUpdates = new WeakSet<UnreadCounts>()

export function quietUnread(unread: UnreadCounts): UnreadCounts {
  quietUpdates.add(unread)
  return unread
}

export const isQuietUnread = (unread: UnreadCounts): boolean => quietUpdates.has(unread)
