// After a move to another server the Mac gives the messages of the earlier one new numbers, below zero (apps/bridge/src/history-move.ts).
// This device may still hold them by their old numbers: in its saved chats, or from a server that was moved back to and still has its
// own copies. They then stand among the newer ones, or hide what was written on the other server. So the oldest row held by a server's
// number is looked up on the Mac, and when it has a new one there, the thread is read again from that row on. Nothing is removed.
import { type FrameOf, type MessageT, newUlid, ownValue } from '@talos-app/protocol'
import { placePage } from './historyPlace.ts'
import { REQUEST_TIMEOUT_MS } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'

/** The most rows read again at once; the relay answers 60 history requests a minute. */
const MOST_ROWS = 4000

export function createMovedHistory(c: SocketCtx) {
  const { store } = c
  const shown: string[] = []
  const moved = new Set<string>()
  const unmoved = new Set<string>() // as far as this connection of the Mac goes

  const ask = async (threadId: string, fields: Record<string, unknown>): Promise<FrameOf<'history.page'>> => {
    const page = await c.requestHistory(
      { request_id: newUlid(), thread_id: threadId, ...fields },
      REQUEST_TIMEOUT_MS,
      'History did not load.',
      true,
    )
    if (page.unavailable) throw new Error(page.unavailable)
    return page
  }

  /** The oldest held row with a server's number that the Mac still has, as the Mac has it. */
  const oldestOnMac = async (threadId: string): Promise<MessageT | undefined> => {
    const held = (ownValue(store.getState().messages, threadId) ?? [])
      .filter((m) => m.seq !== undefined && m.seq >= 0 && m.kind !== 'card')
      .filter((m) => m.receipt !== 'not_delivered' && m.receipt !== 'waiting') // the Mac never got these
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    // one the Mac no longer keeps says nothing: on to a newer one, by halves
    for (let at = 0; at < held.length; at = Math.ceil((at + held.length + 1) / 2)) {
      const { id } = held[at] as MessageT
      const found = (await ask(threadId, { around_id: id, limit: 1 })).messages.find((m) => m.id === id)
      if (found) return found
    }
    return undefined
  }

  const lookNow = async (threadId: string) => {
    if (!reachable() || unmoved.has(threadId)) return
    if (!moved.has(threadId)) {
      // no server has events below 0, so this asks the Mac: does it hold any row of an earlier server?
      const earlier = await ask(threadId, { before_seq: 0, limit: 1 })
      if (earlier.messages.length === 0) return void unmoved.add(threadId)
      moved.add(threadId)
    }
    const first = await oldestOnMac(threadId)
    if (first?.seq === undefined || first.seq >= 0) return
    const rows = [first]
    for (let more = true; more; ) {
      if (rows.length > MOST_ROWS) return
      const page = await ask(threadId, { after_id: (rows.at(-1) as MessageT).id, limit: 100 })
      rows.push(...page.messages)
      more = page.has_newer === true && page.messages.length > 0
    }
    // a card's row has no number on the Mac: the one an earlier server gave it goes
    const lastEarlier = rows.findLastIndex((m) => m.seq !== undefined && m.seq < 0)
    const cards = new Set(rows.slice(0, lastEarlier).flatMap((m) => (m.kind === 'card' ? [m.id] : [])))
    c.batch(() => {
      c.set((s) => ({
        messages: {
          ...s.messages,
          [threadId]: (ownValue(s.messages, threadId) ?? []).map((m) => {
            if (!cards.has(m.id)) return m
            const { seq: _seq, ...rest } = m
            return rest
          }),
        },
        windowCuts: { ...s.windowCuts, [threadId]: first.seq as number }, // the open thread starts over, at its end
      }))
      for (const m of placePage(rows)) c.upsertMessage(m)
    })
  }

  let last = Promise.resolve()
  const look = (threadId: string) => {
    last = last.then(() => lookNow(threadId)).catch(() => {}) // tried again when the thread or the Mac comes back
  }

  function reachable(): boolean {
    const s = store.getState()
    return s.connection === 'online' && s.presence.bridge_online && s.devicePinned
  }
  const holds = (threadId: string) => ownValue(store.getState().messages, threadId)?.some((m) => (m.seq ?? -1) >= 0)
  /** Threads that held rows when the Mac came within reach: what came in since is right. */
  let before = new Set<string>()
  let was = false
  store.subscribe(() => {
    const now = reachable()
    if (now === was) return
    was = now
    if (!now) return
    unmoved.clear() // the Mac may have moved meanwhile
    before = new Set(Object.keys(store.getState().messages).filter(holds))
    for (const id of new Set(shown)) if (before.has(id)) look(id)
  })

  return {
    /** The thread is on screen until the answer is called. */
    show(threadId: string): () => void {
      shown.push(threadId)
      if (before.has(threadId)) look(threadId)
      return () => void shown.splice(shown.indexOf(threadId), 1)
    },
    /** An older page came in, perhaps from the server's own copies. */
    paged(threadId: string): void {
      if (holds(threadId)) look(threadId)
    },
  }
}
