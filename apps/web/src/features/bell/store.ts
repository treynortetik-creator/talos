// The bell's own state: whether its popup is open, what was just snoozed or marked done in it, and the failed cards
// already opened on this device.
import { create } from 'zustand'
import type { BellLine } from './lines.ts'

const OPENED_KEY = 'talos.bell.opened'
const OPENED_MAX = 200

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

export const useBellStore = create<{
  open: 'side' | 'phone' | null
  ghosts: readonly Ghost[]
  opened: ReadonlySet<string>
}>(() => ({ open: null, ghosts: [], opened: loadOpened() }))

/** Sign-out: nothing that waits on an Undo may be sent afterwards. */
export const resetBell = () => useBellStore.setState({ open: null, ghosts: [] })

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
