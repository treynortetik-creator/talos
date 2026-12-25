// "Mark all read", at the foot of the bell's list.
import type { ThreadT } from '@talos-app/protocol'
import { useTalosClient } from '../../lib/client.ts'
import { readUpTo } from './readSeq.ts'
import { hasRow } from './useThreads.ts'

/** The threads a list shows (not archived) that have unread. */
export function listedUnread(s: {
  unread: Record<string, number>
  threads: readonly ThreadT[]
  config: { default_thread: string } | null
}): string[] {
  const listed = new Set(s.threads.filter((t) => hasRow(t, s.config?.default_thread)).map((t) => t.id))
  return Object.entries(s.unread)
    .filter(([id, n]) => n > 0 && listed.has(id))
    .map(([id]) => id)
}

/** Every thread listed under "New" is read up to the newest frame this device has seen; one `thread.read` each. It never answers a card. */
export function MarkAllRead({ ids, onResult }: { ids: readonly string[]; onResult: (ok: boolean) => void }) {
  const client = useTalosClient()
  return (
    <button
      type="button"
      data-testid="mark-all-read"
      aria-label="Mark all read"
      onClick={() => {
        const st = client.store.getState()
        // Nothing is cleared that the relay did not get: offline, every badge stays and the bell says why.
        let ok = true
        for (const id of ids) if (!client.markThreadRead(id, readUpTo(st, id), { needConnection: true })) ok = false
        onResult(ok)
      }}
      className="min-h-11 w-full text-sm font-semibold hover:bg-surface-2"
    >
      Mark all read
    </button>
  )
}
