// The newest message of a thread by the order its own view draws, so a list row and the bottom of the thread agree (#1749).
import type { MessageT } from '@talos-app/protocol'
import { placeSeqOf } from '../../lib/historyPlace.ts'
import { orderTimelineRows } from './Timeline.tsx'

/**
 * A row of the app's own (a notice, an unsent message) has no seq and sits last in the store, however old it is. The
 * thread view places it by time through `orderTimelineRows`; this takes the last row of that same order. When every row
 * has a place the store is already in that order, and its last row is the answer.
 */
export function newestMessage(list: readonly MessageT[] | undefined): MessageT | undefined {
  if (!list || list.length === 0) return undefined
  if (list.every((m) => placeSeqOf(m) !== undefined && m.kind !== 'card')) return list.at(-1)
  const rows = orderTimelineRows([...list], [])
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i]?.message
    if (m) return m
  }
  return undefined
}

/** The highest seq the thread holds: what a "mark read" reaches, whatever sits last in the list. */
export function newestSeq(list: readonly MessageT[] | undefined): number {
  let n = 0
  for (const m of list ?? []) if (m.seq !== undefined && m.seq > n) n = m.seq
  return n
}
