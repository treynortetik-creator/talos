// The bell's own state: whether its popup is open, what was just snoozed or marked done in it, and the failed cards and
// the threads already opened on this device.
import { create } from 'zustand'
import type { BellLine } from './lines.ts'

const OPENED_KEY = 'talos.bell.opened'
const OPENED_MAX = 200
const SEEN_KEY = 'talos.bell.seen'

/** A line that stays drawn in its place, with Undo, after Snooze or Mark done. */
export type Ghost = {
  line: BellLine
  kind: 'snoozed' | 'done'
  read?: { upTo: number; unread: number }
  /** When a snoozed one comes back. */
  until?: number
}

function loadOpened(): ReadonlySet<string> {
  try {
    const v = JSON.parse(localStorage.getItem(OPENED_KEY) ?? '[]') as unknown
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Per thread, when it was last on screen here (relay time). */
function loadSeen(): Readonly<Record<string, number>> {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as unknown
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return {}
    return Object.fromEntries(Object.entries(v).filter(([, at]) => typeof at === 'number'))
  } catch {
    return {}
  }
}

export const useBellStore = create<{
  open: 'side' | 'phone' | null
  ghosts: readonly Ghost[]
  opened: ReadonlySet<string>
  seen: Readonly<Record<string, number>>
}>(() => ({ open: null, ghosts: [], opened: loadOpened(), seen: loadSeen() }))

/** Sign-out: nothing that waits on an Undo may be sent afterwards. */
export const resetBell = () => useBellStore.setState({ open: null, ghosts: [] })

/** ...and on a real one, nothing about what this owner had opened stays on the device. */
export function forgetBell(): void {
  try {
    localStorage.removeItem(OPENED_KEY)
    localStorage.removeItem(SEEN_KEY)
  } catch {
    // no storage: nothing was kept
  }
  useBellStore.setState({ opened: new Set(), seen: {} })
}

export const setBellOpen = (open: 'side' | 'phone' | null) => useBellStore.setState({ open })

export function markOpened(cardId: string): void {
  const { opened } = useBellStore.getState()
  if (opened.has(cardId)) return
  const next = new Set([...opened, cardId].slice(-OPENED_MAX))
  try {
    localStorage.setItem(OPENED_KEY, JSON.stringify([...next]))
  } catch {
    // no storage: it stays opened until the page is closed
  }
  useBellStore.setState({ opened: next })
}

export function markThreadSeen(threadId: string, at: number): void {
  const { seen } = useBellStore.getState()
  // a stream marks the thread with every row: a second is close enough
  if (at - (seen[threadId] ?? 0) < 1000) return
  const next = { ...seen, [threadId]: at }
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(next))
  } catch {
    // no storage: it stays seen until the page is closed
  }
  useBellStore.setState({ seen: next })
}
