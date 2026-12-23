// Which view of an SDK thread's activity the owner last picked, kept per thread on this device (the same way the mute level is):
// "Chat" is the readable list, "Raw feed" the session's own events as they arrive. A thread nobody picked for opens on Chat.
import { ownValue } from '@talos-app/protocol'
import { useSyncExternalStore } from 'react'

export type CurtainView = 'chat' | 'raw'
const KEY = 'talos.curtainView'
const mem = new Map<string, CurtainView>()
const listeners = new Set<() => void>()

const read = (): Record<string, CurtainView> => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown
    return v && typeof v === 'object' ? (v as Record<string, CurtainView>) : {}
  } catch {
    return Object.fromEntries(mem)
  }
}

export function getCurtainView(threadId: string): CurtainView {
  return (mem.get(threadId) ?? ownValue(read(), threadId)) === 'raw' ? 'raw' : 'chat'
}

export function setCurtainView(threadId: string, view: CurtainView): void {
  mem.set(threadId, view)
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...read(), [threadId]: view }))
  } catch {
    // blocked storage: the in-memory copy still serves this session
  }
  for (const l of listeners) l()
}

if (typeof window !== 'undefined') {
  // "Restore this device's defaults", here or in another tab, takes the stored picks away: forget this tab's copy too.
  // Any other change is left alone, so two tabs can still show one thread in two ways.
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY && e.key !== null) return
    try {
      if (localStorage.getItem(KEY) !== null) return
    } catch {}
    mem.clear()
    for (const l of listeners) l()
  })
}

/** The thread's view, live: the switch and the screen both follow it. */
export function useCurtainView(threadId: string): CurtainView {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
    () => getCurtainView(threadId),
  )
}
