// "Let it sleep" and "Wake it up" in a thread's menus: puts a thread under the moon by hand (quietThreads.ts). The relay keeps it,
// so it is the same on every device, and a new message or card wakes the thread. A thread and its side chats sleep together.
import type { ThreadT } from '@talos-app/protocol'
import { type ReactNode, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useBusyThread, useQuietThreadIds } from './quietThreads.ts'
import { readPoint } from './readSeq.ts'

/** Undefined where the choice makes no sense: the main thread, a side chat, an archived thread, an older Talos server. */
function useSleep(
  thread: ThreadT,
): { label: string; hint: string | null; can: boolean; run: () => boolean } | undefined {
  const client = useTalosClient()
  const quiet = useQuietThreadIds().has(thread.id)
  const busy = useBusyThread(thread.id)
  const online = useTalos((s) => s.connection === 'online')
  // as the menu opened: what comes in while it is open was not seen, and must not be marked read (#2337)
  const [seen] = useState(() => {
    const s = client.store.getState()
    return [thread, ...s.threads.filter((t) => t.parent_id === thread.id && !t.archived)].map((t) => ({
      id: t.id,
      ...readPoint(s, t.id),
    }))
  })
  const can = useTalos(
    (s) =>
      s.threadUse !== undefined &&
      s.config !== null &&
      thread.id !== s.config.default_thread &&
      thread.kind !== 'system' &&
      !thread.archived &&
      !s.threads.some((t) => t.id === thread.parent_id && !t.archived),
  )
  if (!can) return undefined
  return {
    label: quiet ? 'Wake it up' : 'Let it sleep',
    can: online && (quiet || !busy),
    hint: !online
      ? 'You are offline right now'
      : quiet
        ? null
        : busy
          ? 'Once it is done and nothing in it waits for you'
          : 'Comes back with the next message',
    run: () => {
      const ids = seen.map((t) => t.id)
      if (!client.setThreadsAsleep(ids, !quiet)) return false
      // what was not read yet would keep it in the list
      if (!quiet)
        for (const t of seen)
          if (t.unread > 0) client.markThreadRead(t.id, t.upTo, { needConnection: true, unreadThen: t.unread })
      return true
    },
  }
}

/** A menu entry with a small line that says what it means for the thread. */
export function TwoLines({ label, hint }: { label: string; hint: string | null }) {
  return (
    <span className="flex min-w-0 flex-col py-1.5">
      {label}
      {hint && <span className="text-xs text-text-2">{hint}</span>}
    </span>
  )
}

/** The line in a thread's menu. `onDone`: false when the Talos server could not be reached. */
export function SleepItem({
  thread,
  className,
  role,
  icon,
  onDone,
}: {
  thread: ThreadT
  className: string
  role?: 'menuitem'
  icon?: ReactNode
  onDone: (ok: boolean) => void
}) {
  const sleep = useSleep(thread)
  if (!sleep) return null
  return (
    <button
      type="button"
      role={role}
      data-testid="thread-sleep"
      disabled={!sleep.can}
      className={className}
      onClick={() => onDone(sleep.run())}
    >
      {icon}
      <TwoLines label={sleep.label} hint={sleep.hint} />
    </button>
  )
}
