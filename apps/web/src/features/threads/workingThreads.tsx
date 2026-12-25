// Which threads are at work, for the mark on their icon. A thread with its own session: the Mac's session list says so (the
// agent's own `set_status` is rarely set). The others: the thread Main's running turn belongs to. With this device or the Mac
// offline nothing is known, so nothing is marked.
import type { ThreadT, WorkersStatusT } from '@talos-app/protocol'
import { type ReactNode, useMemo } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useShownMacOnline } from '../../lib/linkShown.ts'
import { useRelayNow } from '../cards/util.ts'
import { useMainTurnThread } from '../session/useMainTurnHere.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { sessionWords } from '../thread-sessions/words.ts'
import type { ThreadGroup } from './subThreads.ts'

export function workingThreads(
  status: WorkersStatusT | undefined,
  mainTurn: string | undefined,
  online: boolean,
  now: number,
): ReadonlySet<string> {
  const out = new Set<string>()
  if (!online) return out
  if (mainTurn !== undefined) out.add(mainTurn)
  for (const item of status?.supervisor_online ? status.threads : []) {
    if (item.state === 'parked') continue // on its way back from a restart: nothing is being worked on
    const { tone } = sessionWords({ item, now, supervisorOnline: true })
    if (tone === 'working' || tone === 'long') out.add(item.thread_id)
  }
  return out
}

/** A closed parent carries its side chats' mark, as it does their unread. */
export const atWork = (
  working: ReadonlySet<string>,
  g: ThreadGroup<Pick<ThreadT, 'id' | 'parent_id'>>,
  open: boolean,
) => working.has(g.thread.id) || (!open && g.subs.some((x) => working.has(x.id)))

export function useWorkingThreads(): ReadonlySet<string> {
  const status = useWorkersStatus()
  const mainTurn = useMainTurnThread()
  const connected = useTalos((s) => s.connection === 'online')
  const macOnline = useShownMacOnline()
  const now = useRelayNow(30_000)
  return useMemo(
    () => workingThreads(status, mainTurn, connected && macOnline, now),
    [status, mainTurn, connected, macOnline, now],
  )
}

/** The icon with a small still mark at its lower right while the thread is at work: three dots, as somebody writing. */
export function WorkingIcon({ working, children }: { working: boolean; children: ReactNode }) {
  if (!working) return children
  return (
    <span className="relative inline-flex shrink-0">
      {children}
      <span
        data-testid="working-mark"
        role="img"
        aria-label="working"
        title="Working"
        className="absolute -right-1.5 -bottom-1 flex h-3 w-[18px] items-center justify-center gap-[2px] rounded-pill bg-[var(--talos-cream)] shadow-[0_0_0_2px_var(--chrome)]"
      >
        {[0, 1, 2].map((i) => (
          <span key={i} className="size-[3px] rounded-pill bg-[var(--talos-black)]" />
        ))}
      </span>
    </span>
  )
}
