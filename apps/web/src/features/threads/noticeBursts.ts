// Notices the app draws itself ("A message failed its security check and was dropped.") can repeat dozens of times when
// something unsigned keeps knocking. A burst is drawn once, with a count.
import type { MessageT } from '@talos-app/protocol'

/**
 * A plain notice: the app's own system text. Rows that carry actions, a handoff, a heartbeat, a rewind point or a page
 * mean more than their text, so they never merge.
 */
function isPlainNotice(m: MessageT | undefined): m is MessageT {
  return (
    m !== undefined &&
    m.author === 'system' &&
    m.kind === 'text' &&
    m.seq === undefined &&
    !m.heartbeat &&
    !m.handoff &&
    !m.page &&
    m.rewind_after_seq === undefined &&
    (m.actions?.length ?? 0) === 0 &&
    (m.attachments?.length ?? 0) === 0
  )
}

/** The local calendar day of a row: a burst never runs across the day heading. */
const dayOf = (iso: string): string => new Date(iso).toDateString()

/**
 * Merges a burst of identical notices into one row carrying `repeat` (how many). A burst is notices that sit next to
 * each other in the ordered rows (no message or card between), in the same thread, with the same text, on the same
 * local day. There is no gap limit inside a day: the 12 in the 1530 report spread over four hours and are one burst.
 * The merged row keeps the first notice's key (so it does not remount as the burst grows) and the newest one's time.
 * Nothing stored is touched: the other notices are only not drawn.
 */
export function collapseNoticeBursts<R extends { key: string; at: string; message?: MessageT }>(
  rows: R[],
): (R & { repeat?: number })[] {
  const out: (R & { repeat?: number })[] = []
  for (const row of rows) {
    const prev = out[out.length - 1]
    const m = row.message
    const p = prev?.message
    if (
      prev &&
      isPlainNotice(m) &&
      isPlainNotice(p) &&
      p.thread_id === m.thread_id &&
      p.text === m.text &&
      dayOf(prev.at) === dayOf(row.at)
    ) {
      out[out.length - 1] = { ...prev, at: row.at, repeat: (prev.repeat ?? 1) + 1 }
      continue
    }
    out.push(row)
  }
  return out
}
