// After a move to another server the Mac gives the messages of the earlier one new numbers, below zero (apps/bridge/src/history-move.ts).
// This device may still hold them by their old numbers: in its saved chats, or from a server that was moved back to and still has its
// own copies. They then stand among the newer ones, or hide what was written on the other server. So the oldest row held by a server's
// number is looked up on the Mac, and when it has a new one there, the thread is read again from that row on. What was written on
// another server also gets numbers below zero: when the Mac's newest of those is above the newest held here, the thread is read from
// that held row on. Nothing is removed.
import { type FrameOf, type MessageT, newUlid, ownValue } from '@talos-app/protocol'
import { placePage, placeSeqOf } from './historyPlace.ts'
import { onOwnServer } from './ownServer.ts'
import { REQUEST_TIMEOUT_MS } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'

/** The most rows read again at once; the relay answers 60 history requests a minute. */
const MOST_ROWS = 4000

const placeOf = (m: MessageT): number => m.seq ?? 0

export function createMovedHistory(c: SocketCtx) {
  const { store } = c
  const shown: string[] = []
  /** The Mac's newest number below 0 in a thread, undefined when it has none: as far as this connection of the Mac goes. */
  const newestEarlier = new Map<string, number | undefined>()
  /** Threads with more than MOST_ROWS to read again: left alone until they are opened anew, or every older page would start over. */
  const tooLong = new Set<string>()

  const ask = async (threadId: string, fields: Record<string, unknown>): Promise<FrameOf<'history.page'>> => {
    const page = await c.requestHistory(
      { request_id: newUlid(), thread_id: threadId, ...fields },
      REQUEST_TIMEOUT_MS,
      'History did not load.',
      true,
    )
    if (page.unavailable) throw new Error(page.unavailable)
    return { ...page, messages: page.messages.filter((m) => m.thread_id === threadId) }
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
    if (!reachable() || tooLong.has(threadId)) return
    if (!newestEarlier.has(threadId)) {
      // no server has events below 0, so this asks the Mac: does it hold any row of an earlier server?
      const { messages } = await ask(threadId, { before_seq: 0, limit: 1 })
      newestEarlier.set(threadId, messages.findLast((m) => m.seq !== undefined)?.seq)
    }
    const newest = newestEarlier.get(threadId)
    if (newest === undefined) return
    const first = await oldestOnMac(threadId)
    const held = (ownValue(store.getState().messages, threadId) ?? [])
      .filter((m) => m.seq !== undefined && m.seq < 0)
      .reduce<MessageT | undefined>((a, m) => (a && placeOf(a) > placeOf(m) ? a : m), undefined)
    const missed = held !== undefined && placeOf(held) < newest
    const from = [...(first ? [first] : []), ...(missed ? [held] : [])]
      .filter((m) => placeOf(m) < 0)
      .sort((a, b) => placeOf(a) - placeOf(b))[0]
    if (!from) return
    const rows = [from]
    for (let more = true; more; ) {
      if (rows.length > MOST_ROWS) return void tooLong.add(threadId)
      const page = await ask(threadId, { after_id: (rows.at(-1) as MessageT).id, limit: 100 })
      rows.push(...page.messages)
      more = page.has_newer === true && page.messages.length > 0
    }
    if (from === held && rows.length === 1) return // the Mac no longer has that row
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
        windowCuts: { ...s.windowCuts, [threadId]: missed ? newest : placeOf(from) }, // the open thread starts over, at its end
      }))
      for (const m of placePage(rows)) c.upsertMessage(m)
    })
  }

  /**
   * What was said in the Mac app's small chat while its own server was away: only the Mac has it, with no number, so no server sends it
   * and no older page holds it. Looked up among the newest rows, after the oldest one held here.
   */
  const fromSmallChat = async (threadId: string) => {
    if (!reachable() || !onOwnServer()) return
    const { messages } = await ask(threadId, { limit: 60 })
    const held = ownValue(store.getState().messages, threadId) ?? []
    const oldest = held.reduce((n, m) => Math.min(n, m.seq ?? n), Number.POSITIVE_INFINITY)
    const missed = placePage(messages).filter(
      (m) =>
        m.seq === undefined && m.kind !== 'card' && (placeSeqOf(m) ?? 0) >= oldest && !held.some((h) => h.id === m.id),
    )
    if (missed.length)
      c.batch(() => {
        for (const m of missed) c.upsertMessage(m)
      })
  }

  let last = Promise.resolve()
  const look = (threadId: string) => {
    // each tried again when the thread or the Mac comes back
    last = last
      .then(() => lookNow(threadId))
      .catch(() => {})
      .then(() => fromSmallChat(threadId))
      .catch(() => {})
  }

  function reachable(): boolean {
    const s = store.getState()
    return s.connection === 'online' && s.presence.bridge_online && s.devicePinned
  }
  const holds = (threadId: string) => ownValue(store.getState().messages, threadId)?.some((m) => m.seq !== undefined)
  /** Threads that held rows when the Mac came within reach: what came in since is right. */
  let before = new Set<string>()
  let was = false
  store.subscribe(() => {
    const now = reachable()
    if (now === was) return
    was = now
    if (!now) return
    newestEarlier.clear() // the Mac may have moved meanwhile
    before = new Set(Object.keys(store.getState().messages).filter(holds))
    for (const id of new Set(shown)) if (before.has(id)) look(id)
  })

  return {
    /** The thread is on screen until the answer is called. */
    show(threadId: string): () => void {
      shown.push(threadId)
      tooLong.delete(threadId)
      if (before.has(threadId)) look(threadId)
      return () => void shown.splice(shown.indexOf(threadId), 1)
    },
    /** An older page came in, perhaps from the server's own copies. */
    paged(threadId: string): void {
      if (holds(threadId)) look(threadId)
    },
  }
}
