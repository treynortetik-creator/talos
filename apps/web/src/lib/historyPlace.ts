// Where a message sits among the relay's numbered rows. The Mac's history holds rows the relay never numbered and sends
// each one in its place in the page. That place is kept, as T3 Code keeps an older page in the order the server sent it:
// without it such a row reads as a local unsent one and is drawn under every newer message (#1768).
import type { MessageT } from '@talos-app/protocol'

/** `placeSeq`: a row with no seq of its own sits right after the row with this one (0: before the first). */
export type PlacedMessage = MessageT & { placeSeq?: number }

export const placeSeqOf = (m: MessageT): number | undefined => m.seq ?? (m as PlacedMessage).placeSeq

/** The row in its place but without its number, which would read as "loaded from here on". */
export const placeOnly = (m: MessageT): MessageT => {
  const { seq: _seq, ...rest } = m
  const placeSeq = placeSeqOf(m)
  return placeSeq === undefined ? m : ({ ...rest, placeSeq } as PlacedMessage)
}

/** Timeline order: by place, a numbered row before the rows placed after it, rows with no place (unsent) last. */
export const byPlace = (a: MessageT, b: MessageT): number =>
  (placeSeqOf(a) ?? Number.MAX_SAFE_INTEGER) - (placeSeqOf(b) ?? Number.MAX_SAFE_INTEGER) ||
  Number(a.seq === undefined) - Number(b.seq === undefined)

/** A card row from the Mac's history: it has no number and no place, so it stands last in a list whenever it was sent. */
export const isOldCard = (m: MessageT): boolean => m.kind === 'card' && m.seq === undefined

/** Card rows keep no place: the timeline puts them by their card's state and time. */
const placeable = (m: MessageT) => m.seq === undefined && m.kind !== 'card'

/** A history page (oldest first) with each unnumbered row placed after the numbered row it follows. */
export function placePage(page: readonly MessageT[]): MessageT[] {
  // A page cut by size can open on rows whose numbered row was left out: they go just before the page's first number.
  let last = (page.find((m) => m.seq !== undefined)?.seq ?? 1) - 1
  return page.map((m) => {
    if (m.seq !== undefined) last = m.seq
    return placeable(m) ? { ...m, placeSeq: last } : m
  })
}

/**
 * A cache written before rows had a place. A row with no seq and no receipt that is not waiting to be sent came from
 * history, so it is placed by its time. `waiting` holds the ids of the rows still in the outbox.
 */
export function placeCached(list: MessageT[], waiting: ReadonlySet<string>): MessageT[] {
  const stale = (m: MessageT) =>
    placeable(m) &&
    placeSeqOf(m) === undefined &&
    m.receipt === undefined &&
    m.author !== 'system' && // the app's own notes are placed by time already
    !waiting.has(m.id)
  if (!list.some(stale)) return list
  const numbered = list.filter((m) => m.seq !== undefined)
  return list
    .map((m) => {
      if (!stale(m)) return m
      const at = Date.parse(m.created_at)
      const placeSeq = numbered.reduce((n, x) => (Date.parse(x.created_at) <= at ? Math.max(n, x.seq as number) : n), 0)
      return { ...m, placeSeq }
    })
    .sort(byPlace)
}
