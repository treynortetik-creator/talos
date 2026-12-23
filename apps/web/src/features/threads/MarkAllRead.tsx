// "Mark all read", shared by the thread list and the phone's menu.
import type { ThreadT } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { readUpTo } from './readSeq.ts'

/** The threads a list shows (not archived) that have unread. */
export function listedUnread(s: { unread: Record<string, number>; threads: readonly ThreadT[] }): string[] {
  const listed = new Set(s.threads.filter((t) => !t.archived).map((t) => t.id))
  return Object.entries(s.unread)
    .filter(([id, n]) => n > 0 && listed.has(id))
    .map(([id]) => id)
}

/** How long the button keeps its place after the last unread is gone. */
const KEEPS_PLACE_MS = 2000

/**
 * Whether a menu shows the button: while something is unread, and a moment longer, dimmed. Gone at once, the rows around it
 * would move under the finger, and a second tap would open one of them.
 */
export function useMarkAllReadShown(): boolean {
  const any = useTalos((s) => listedUnread(s).length > 0)
  const [kept, setKept] = useState(any)
  useEffect(() => {
    if (any) return setKept(true)
    const timer = setTimeout(() => setKept(false), KEEPS_PLACE_MS)
    return () => clearTimeout(timer)
  }, [any])
  return any || kept
}

/** `onChrome`: in the dark menu, where the page's hover color is as light as the words.
 * Every thread that shows unread is read up to the newest frame this device has seen; one `thread.read` each. */
export function MarkAllRead({ onChrome, onResult }: { onChrome?: boolean; onResult: (ok: boolean) => void }) {
  const client = useTalosClient()
  // only threads a list shows: an archived thread's unread is never on screen, so it must not enable the button
  const any = useTalos((s) => listedUnread(s).length > 0)
  return (
    <button
      type="button"
      data-testid="mark-all-read"
      aria-label="Mark all read"
      disabled={!any}
      onClick={() => {
        const st = client.store.getState()
        // Nothing is cleared that the relay did not get: offline, every badge stays and the header says why.
        let ok = true
        for (const id of listedUnread(st))
          if (!client.markThreadRead(id, readUpTo(st, id), { needConnection: true })) ok = false
        onResult(ok)
      }}
      className={cn(
        'min-h-11 rounded-button px-3 text-sm font-semibold disabled:opacity-40',
        onChrome ? 'hover:bg-chrome-hover' : 'hover:bg-surface-2',
      )}
    >
      Mark all read
    </button>
  )
}
