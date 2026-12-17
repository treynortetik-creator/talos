import type { ThreadT } from '@talos-app/protocol'

/**
 * The thread list after Archive or Restore on one thread, in the shape the Mac accepts (subThreadPatchIssue): a live
 * sub-thread may not sit under an archived parent. So Archive on a parent takes its live sub-threads with it, and
 * Restore on a sub-thread whose parent is archived restores that parent too.
 */
export function withArchiveToggled(list: ThreadT[], id: string): ThreadT[] {
  const thread = list.find((t) => t.id === id)
  if (!thread) return list
  if (!thread.archived) return list.map((t) => (t.id === id || t.parent_id === id ? { ...t, archived: true } : t))
  const parent = thread.parent_id
  return list.map((t) => (t.id === id || (parent && t.id === parent) ? { ...t, archived: false } : t))
}
