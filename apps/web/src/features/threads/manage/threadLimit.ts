// The limit on threads, and the words that say how to get under it (docs/THREADS.md). Archived threads count only for a Mac from
// before `active_threads` in its status, or while an open window is too old to read more than 40 threads.
import { countedThreads, MAX_THREADS, type ThreadT } from '@talos-app/protocol'
import { useTalos } from '../../../lib/client.ts'
import { useBridgeActiveThreads } from '../../thread-sessions/store.ts'

export const THREAD_LIMIT_OLD_MAC = 'Archived threads count too. Update Talos on your Mac to delete one.'

/** Why archived threads count now, or null when they do not. */
export type ArchivedCount = 'old_mac' | 'old_window' | null

/** Whether a new thread is refused now, and what to tell the owner. */
export function threadLimit(threads: readonly ThreadT[], deletes: boolean, counts: ArchivedCount) {
  const full = countedThreads(threads, !deletes || counts !== null) >= MAX_THREADS
  const all = `You have ${MAX_THREADS} threads, including archived ones.`
  const note = !deletes
    ? `${all} ${THREAD_LIMIT_OLD_MAC}`
    : countedThreads(threads, false) >= MAX_THREADS || counts === null
      ? `You have ${MAX_THREADS} active threads. ${counts ? 'Archive one, then delete it, to make room.' : 'Archive one to make room.'}`
      : counts === 'old_mac'
        ? `${all} Update Talos on your Mac, or delete an archived one.`
        : `${all} Close or reload your older Talos window, or delete an archived one.`
  return { full, note }
}

/** What archiving does for the limit, beside the Archive button. */
export function archiveNote(deletes: boolean, archived: boolean, counts: ArchivedCount): string {
  if (!deletes) return "Archive only: this Mac can't delete a thread yet. Restore it any time."
  if (archived) return 'Restore it any time, or delete it for good.'
  return counts
    ? 'Archiving hides it; delete it once it is archived to free its place. Restore it any time.'
    : 'Archiving puts it away and frees its place. Restore it any time, or delete it once it is archived.'
}

export function useArchivedCount(): ArchivedCount {
  const mac = useBridgeActiveThreads()
  const window = useTalos((s) => s.presence.legacy_threads === true)
  return mac === 'old' ? 'old_mac' : window ? 'old_window' : null
}

export function useThreadLimit() {
  const threads = useTalos((s) => s.threads)
  return threadLimit(threads, useThreadDeletes(), useArchivedCount())
}

/**
 * Whether this Mac deletes an archived thread (guards, clears what it kept, never reuses the id). Only a Mac that does sends
 * `deleted_threads` in its config, an empty list included; an older Mac, or an older relay that drops the key, leaves it out.
 */
export const useThreadDeletes = (): boolean => useTalos((s) => s.config?.deleted_threads !== undefined)
