// "Mark all read", at the foot of the bell's list.
import type { ThreadT } from '@talos-app/protocol'
import { useState } from 'react'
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

/** Mark each thread up to its newest message on this device. Pending cards stay open. */
export function MarkAllRead({ ids, onResult }: { ids: readonly string[]; onResult: (ok: boolean) => void }) {
  const client = useTalosClient()
  const [failed, setFailed] = useState(false)
  return (
    <>
      {failed && (
        <p role="status" className="m-0 px-3 pt-2 text-sm text-text-2">
          Not connected, so nothing was marked read.
        </p>
      )}
      <button
        type="button"
        data-testid="mark-all-read"
        aria-label="Mark all read"
        onClick={() => {
          const st = client.store.getState()
          let ok = true
          for (const id of ids) if (!client.markThreadRead(id, readUpTo(st, id), { needConnection: true })) ok = false
          setFailed(!ok)
          onResult(ok)
        }}
        className="min-h-11 w-full text-sm font-semibold hover:bg-surface-2"
      >
        Mark all read
      </button>
    </>
  )
}
