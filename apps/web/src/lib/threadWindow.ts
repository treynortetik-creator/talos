// When a reader leaves or settles at the end, older pages can go. They come back page by page, as after a reload.
import { type MessageT, ownValue } from '@talos-app/protocol'
import { useLayoutEffect } from 'react'
import type { StoreApi } from 'zustand/vanilla'
import { type ClientState, useTalosClient } from './client.ts'
import { byPlace, placeOnly, placeSeqOf } from './historyPlace.ts'
import { HISTORY_PAGE } from './socket-constants.ts'

/** After the next screen has painted. A thread shown again by then is left alone. */
const LEFT_MS = 500

/**
 * The newest `limit` rows with a place, from a numbered one on (older pages are asked for by number), and more when
 * rows after `readUpto` lie before them. Rows with no place stay: they are not sent yet, or only this device has them.
 * An owner's message the agent is not known to have stays without its number, so its page is still asked for.
 */
export function newestRows(rows: MessageT[], limit: number, readUpto: number): MessageT[] {
  if (rows.length <= limit) return rows
  const placed = rows.filter((m) => placeSeqOf(m) !== undefined).sort(byPlace)
  let from = placed.length - limit
  while (from > 0 && (placed[from]?.seq === undefined || (placeSeqOf(placed[from - 1] as MessageT) ?? 0) > readUpto))
    from--
  if (from <= 0) return rows
  const gone = new Set(placed.slice(0, from))
  const since = Date.parse((placed[from] as MessageT).created_at)
  return rows.flatMap((m) => {
    if (gone.has(m))
      return m.author === 'owner' && m.receipt && !['delivered', 'seen'].includes(m.receipt) ? [placeOnly(m)] : []
    // a card's row from the Mac's history has no place: it goes, and comes back, with its page. The card itself stays.
    return m.kind === 'card' && placeSeqOf(m) === undefined && Date.parse(m.created_at) < since ? [] : [m]
  })
}

export const readThrough = (s: Partial<ClientState>, id: string): number =>
  (ownValue(s.unread ?? {}, id) ?? 0) > 0 ? (ownValue(s.readUpto ?? {}, id) ?? 0) : Number.POSITIVE_INFINITY

/** `showThread` of a client. `paging`: an older page is on its way, which continues from the rows held now. */
export function createThreadWindow(store: StoreApi<ClientState>, limit: number, paging = (_threadId: string) => false) {
  const shown = new Map<string, number>()
  const cut = (id: string, atEnd = false, openedThrough = Number.POSITIVE_INFINITY) => {
    if ((shown.get(id) ?? 0) !== (atEnd ? 1 : 0)) return
    if (paging(id)) {
      if (!atEnd) setTimeout(cut, LEFT_MS, id)
      return
    }
    store.setState((s) => {
      // only while the Mac can send them again: what was read without a connection stays until the next leave
      if (s.connection !== 'online' || !s.presence.bridge_online || !s.devicePinned) return s
      const rows = ownValue(s.messages, id) ?? []
      const kept = newestRows(rows, limit, Math.min(openedThrough, readThrough(s, id)))
      if (kept.length === rows.length) return s
      // The page before a long unread part was asked for to place its line: letting it go would only bring it back, for ever.
      if (atEnd && rows.length - kept.length <= HISTORY_PAGE) return s
      return {
        messages: { ...s.messages, [id]: kept },
        windowCuts: { ...s.windowCuts, [id]: { trimmedAt: s.lastSeq } },
      }
    })
  }
  const show = (id: string): (() => void) => {
    shown.set(id, (shown.get(id) ?? 0) + 1)
    return () => {
      const left = (shown.get(id) ?? 1) - 1
      if (left > 0) shown.set(id, left)
      else {
        shown.delete(id)
        setTimeout(cut, LEFT_MS, id)
      }
    }
  }
  return Object.assign(show, { atEnd: (id: string, openedThrough?: number) => cut(id, true, openedThrough) })
}

/** Says that this thread's rows are on screen, for as long as the component is. */
export function useShownThread(threadId: string): void {
  const client = useTalosClient()
  useLayoutEffect(() => client.showThread?.(threadId), [client, threadId])
}
