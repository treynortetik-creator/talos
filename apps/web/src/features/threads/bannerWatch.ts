// D18: decides when a reply in another thread earns a jump banner. Pure over the client store so it can be driven by the
// real socket client in a test.

import { type MessageT, ownValue } from '@talos-app/protocol'
import type { ClientState } from '../../lib/client.ts'
import { isQuietUnread } from '../../lib/unreadUpdate.ts'

/** A reply older than this is a replay (reconnect, catch-up), not news. */
export const FRESH_REPLY_MS = 120_000

export type Banner = { key: string; threadId: string; name: string; snippet: string; format?: MessageT['format'] }

type StoreLike = { getState(): ClientState; subscribe(fn: () => void): () => void }

/**
 * The socket client stores a live reply and increments unread in the same turn, sometimes in separate writes.
 * Match the count increase to a newly added reply. Read marks and restored counts never announce replies.
 */
export function watchForBanner(
  store: StoreLike,
  onScreenThread: (s: ClientState) => string | null,
  show: (b: Banner) => void,
  now: () => number = Date.now,
  /** The Mac companion may take a reply (true): the page holds it for him and shows no banner; false shows it as always. */
  hold: (b: Banner) => boolean = () => false,
): () => void {
  const fired = new Map<string, number>()
  let sweepAt = 0
  const counted = new Map<string, MessageT[]>()
  let arrivalBaseline: ClientState['messages'] | undefined
  let previous = store.getState()
  return store.subscribe(() => {
    const s = store.getState()
    const before = previous
    previous = s
    if (s.unread !== before.unread && isQuietUnread(s.unread)) {
      arrivalBaseline = undefined
      counted.clear()
      return
    }

    if (!arrivalBaseline && s.messages !== before.messages) {
      arrivalBaseline = before.messages
      queueMicrotask(() => {
        arrivalBaseline = undefined
        counted.clear()
      })
    }
    if (!arrivalBaseline || s.unread === before.unread) return

    // A replay too old to earn a banner needs no duplicate check. Catch-up can arrive out of order.
    const at = now() + (s.clockOffset ?? 0)
    if (at >= sweepAt) {
      for (const [id, time] of fired) if (at - time > FRESH_REPLY_MS) fired.delete(id)
      sweepAt = at + FRESH_REPLY_MS
    }
    const found: { banner: Banner; time: number }[] = []
    for (const [tid, n] of Object.entries(s.unread)) {
      const old = ownValue(before.unread, tid) ?? 0
      if (n === old) continue
      const rows = ownValue(s.messages, tid)
      if (!rows) continue
      const priorRows = counted.get(tid) ?? ownValue(arrivalBaseline, tid)
      counted.set(tid, rows)
      if (n < old || rows === priorRows) continue
      const t = s.threads.find((x) => x.id === tid)
      // Push honors a thread's notify setting; the banner does too: only "all" interrupts
      if (!t || t.archived || t.notify !== 'all') continue
      if (tid === onScreenThread(s)) continue
      const priorIds = new Set(priorRows?.map((row) => row.id))
      const m = [...rows].reverse().find((row) => row.author === 'agent' && !priorIds.has(row.id))
      if (!m || fired.has(m.id)) continue
      const time = Date.parse(m.created_at)
      if (!Number.isFinite(time) || at - time > FRESH_REPLY_MS) continue
      fired.set(m.id, time)
      found.push({
        time,
        banner: {
          key: m.id,
          threadId: tid,
          name: t.name,
          snippet:
            m.format === 'markdown'
              ? (m.text ?? '').slice(0, 4000)
              : (m.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 90),
          format: m.format,
        },
      })
    }
    // The companion numbers held replies in the order it receives them. Show the newest reply it did not hold.
    const last = found
      .sort((a, b) => a.time - b.time)
      .map(({ banner }) => banner)
      .filter((b) => !hold(b))
      .at(-1)
    if (last) show(last)
  })
}
