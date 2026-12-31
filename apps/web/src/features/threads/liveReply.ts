// The agent's reply as it is being written (protocol reply-partial.ts, #1720): the text so far, by thread. Memory only, on purpose: it is
// never a row of the thread, never saved and never counted, so a reload shows the finished message alone. Only the row that draws it
// (LiveReplyRow) reads this store; the timeline does not.
import { ownValue, REPLY_OPEN_MAX, ThreadId } from '@talos-app/protocol'
import { create } from 'zustand'
import { noteLine } from './readerLine.ts'

/** A row that has heard nothing for this long is dropped: the Mac or the link went away mid-reply. */
export const LIVE_REPLY_STALE_MS = 20_000

/** When the finished message of a thread took over from its live row (thread id to time), until the timeline has looked at it. */
const landed = new Map<string, number>()
const LANDED_MS = 2000

/** The message of `thread` has just taken over from its live row. */
export function noteLanded(thread: string): void {
  landed.set(thread, Date.now())
  noteLine(thread) // while the live row still stands
}

/** True once for a takeover noted in the last 2 s: the timeline asks as the new row arrives, and a late or repeated ask is no. */
export function takeLanded(thread: string): boolean {
  const at = landed.get(thread)
  landed.delete(thread)
  return at !== undefined && Date.now() - at < LANDED_MS
}

/** The conversations on screen now (ThreadView), and who hears that they changed (the socket: socket-lifecycle.ts). */
const open = new Map<string, number>()
const openListeners = new Set<() => void>()
let openQueued = false

export const openThreads = (): string[] =>
  [...open.keys()].filter((t) => ThreadId.safeParse(t).success).slice(0, REPLY_OPEN_MAX)

function openChanged(): void {
  if (openQueued) return
  openQueued = true
  // from one conversation to the next is one change
  queueMicrotask(() => {
    openQueued = false
    for (const fn of [...openListeners]) fn()
  })
}

/** `thread` is on screen until the returned function is called. */
export function noteOpen(thread: string): () => void {
  open.set(thread, (open.get(thread) ?? 0) + 1)
  openChanged()
  return () => {
    const left = (open.get(thread) ?? 1) - 1
    if (left > 0) open.set(thread, left)
    else open.delete(thread)
    openChanged()
  }
}

export function onOpenThreads(fn: () => void): () => void {
  openListeners.add(fn)
  return () => void openListeners.delete(fn)
}

/** `id`: the frame that brought it to `text`; a piece is added only to the text of the frame it names. */
export type LiveReply = { key: string; text: string; at: number; id?: string | undefined }

type LiveReplyState = {
  byThread: Record<string, LiveReply>
  /** The text so far of reply `key` in `thread`; a new key replaces the old one. `at` is when it arrived here. */
  set(thread: string, key: string, text: string, at: number, id?: string): void
  /** The row of `thread` goes (its message arrived, or the reply was refused); with `key`, only if it is that reply's. */
  drop(thread: string, key?: string): void
  /** Every row goes (a new connection, a sign-out). */
  clear(): void
}

export const useLiveReply = create<LiveReplyState>((set) => ({
  byThread: {},
  set: (thread, key, text, at, id) => set((s) => ({ byThread: { ...s.byThread, [thread]: { key, text, at, id } } })),
  drop: (thread, key) =>
    set((s) => {
      const was = ownValue(s.byThread, thread)
      if (!was || (key !== undefined && was.key !== key)) return s
      const { [thread]: _gone, ...rest } = s.byThread
      return { byThread: rest }
    }),
  clear: () => set((s) => (Object.keys(s.byThread).length === 0 ? s : { byThread: {} })),
}))
