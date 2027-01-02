// Which threads have the Session panel docked on this desktop. Per device (localStorage), per thread: only where the owner
// opened it. The list is newest used first and short; the longest unused threads drop off the end. Phones never read this:
// their Session panel is a drawer from the header.
import { useEffect, useSyncExternalStore } from 'react'

export const SESSION_DOCK_KEY = 'talos-session-docks'
const MAX_THREADS = 50

const subs = new Set<() => void>()
function read(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SESSION_DOCK_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((t) => typeof t === 'string').slice(0, MAX_THREADS) : []
  } catch {
    return []
  }
}
let open = typeof window === 'undefined' ? [] : read()

function save(next: string[]) {
  open = next.slice(0, MAX_THREADS)
  try {
    if (open.length > 0) localStorage.setItem(SESSION_DOCK_KEY, JSON.stringify(open))
    else localStorage.removeItem(SESSION_DOCK_KEY)
  } catch {}
  for (const s of subs) s()
}

export const sessionDockOpen = (threadId: string): boolean => open.includes(threadId)

export function setSessionDockOpen(threadId: string, next: boolean) {
  const others = open.filter((t) => t !== threadId)
  save(next ? [threadId, ...others] : others)
}

export function toggleSessionDock(threadId: string) {
  setSessionDockOpen(threadId, !sessionDockOpen(threadId))
}

/** Another tab on this device changed it: follow. */
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== SESSION_DOCK_KEY && e.key !== null) return
    open = read()
    for (const s of subs) s()
  })
}

export function useSessionDockOpen(threadId: string | undefined): boolean {
  const here = useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    () => threadId !== undefined && sessionDockOpen(threadId),
    () => false,
  )
  // a visit counts as use: this thread moves to the front, so it is the last to drop off
  useEffect(() => {
    if (threadId !== undefined && here && open[0] !== threadId) setSessionDockOpen(threadId, true)
  }, [threadId, here])
  return here
}
