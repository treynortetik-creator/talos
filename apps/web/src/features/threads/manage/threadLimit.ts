// The limit on threads, and the words that say how to get under it (docs/THREADS.md). While the Mac still counts archived threads
// (BRIDGE_TOTAL_CAP_ENFORCED, lifted by #1825) every thread counts and deleting an archived one makes room. An older Mac counts them
// all too, and cannot delete. Only once the Mac stops counting archived threads does archiving free a place.
import { BRIDGE_TOTAL_CAP_ENFORCED, countedThreads, MAX_THREADS, type ThreadT } from '@talos-app/protocol'
import { useTalos } from '../../../lib/client.ts'

export const THREAD_LIMIT_ROOM = 'Archive or delete a thread to make room.'
export const THREAD_LIMIT_OLD_MAC = 'Archived threads count too. Update Talos on your Mac to delete one.'

/** Whether a new thread is refused now, and what to tell the owner. `total`: the Mac counts archived threads too. */
export function threadLimit(threads: readonly ThreadT[], deletes: boolean, total = BRIDGE_TOTAL_CAP_ENFORCED) {
  const counted = !deletes || total // an older Mac always counts them all
  const full = countedThreads(threads, counted) >= MAX_THREADS
  const archived = threads.some((t) => t.archived)
  const note = !deletes
    ? `You have ${MAX_THREADS} threads, including archived ones. ${THREAD_LIMIT_OLD_MAC}`
    : total
      ? `You have ${MAX_THREADS} threads, including archived ones. ${archived ? 'Delete an archived thread to make room.' : 'Archive a thread, then delete it, to make room.'}`
      : `You have the maximum of ${MAX_THREADS} active threads. ${THREAD_LIMIT_ROOM}`
  return { full, note }
}

/** The line under Archive/Restore in a thread's settings. `total`: the Mac still counts archived threads toward the limit. */
export function archiveNote(deletes: boolean, archived: boolean, total = BRIDGE_TOTAL_CAP_ENFORCED): string {
  if (!deletes) return "Archive only: this Mac can't delete a thread yet. Restore it any time."
  if (archived) return 'Restore it any time, or delete it for good.'
  return total
    ? 'Archiving hides it; delete it once it is archived to free its place. Restore it any time.'
    : 'Archiving puts it away and frees its place. Restore it any time, or delete it once it is archived.'
}

export function useThreadLimit() {
  const threads = useTalos((s) => s.threads)
  return threadLimit(threads, useThreadDeletes())
}

/**
 * Whether this Mac deletes an archived thread (guards, clears what it kept, never reuses the id). Only a Mac that does sends
 * `deleted_threads` in its config, an empty list included; an older Mac, or an older relay that drops the key, leaves it out.
 */
export const useThreadDeletes = (): boolean => useTalos((s) => s.config?.deleted_threads !== undefined)
