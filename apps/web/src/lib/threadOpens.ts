import type { MouseEvent } from 'react'
import { create } from 'zustand'

// How often the owner asked for a screen, per path. A thread that is already on screen starts at its end again when its count moves.
// Every way in says so itself (a thread's row, a shortcut, a notification). It is never read off the address or the history: a
// picture, a card's Details, the back button and thread search all change those while the owner is reading, and so may whatever
// is added next. A way in that forgets to call this costs a scroll; nothing can throw the reader to the end by accident.
const useOpens = create<Record<string, number>>(() => ({}))

const pathOf = (path: string) => new URL(path, 'http://app.invalid').pathname

export const noteOpen = (path: string): void =>
  useOpens.setState((s) => ({ [pathOf(path)]: (s[pathOf(path)] ?? 0) + 1 }))

/** `onClick` of a link that opens `path`. A click that opens another tab or window is not an open here. */
export const opensHere = (path: string) => (e: MouseEvent) => {
  if (e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) noteOpen(path)
}

export const useOpenCount = (pathname: string): number => useOpens((s) => s[pathOf(pathname)] ?? 0)
