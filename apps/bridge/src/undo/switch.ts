// The bridge's side of the undo switch (UNDO in packages/protocol/src/undo.ts). Off: no point is taken, no card is made and
// an approved one restores nothing; points, copies and refs already on disk are left alone. When it is on again, a point
// from before that moment never counts: the work done meanwhile is not in it, so putting it back would undo that work too.
import { UNDO } from '@talos-app/protocol'
import type { HistoryStore } from '../history-store.ts'

export const UNDO_OFF = 'Undo is switched off for now.'
export const UNDO_OFF_TEXT = `${UNDO_OFF} Nothing was changed.`
export const BEFORE_SWITCH = 'That undo point is from before undo was switched on again.'

const WAS_OFF = 'undo:was_off'
const SINCE = 'undo:since'
type Kv = Pick<HistoryStore, 'kvGet' | 'kvSet' | 'kvDelete'>

/** Once per start, before anything reads a point. The history file holds the points too, so the two are never apart. */
export function noteUndoSwitch(store: Kv, now: number): void {
  if (!UNDO.on) store.kvSet(WAS_OFF, '1')
  else if (store.kvGet(WAS_OFF)) {
    store.kvSet(SINCE, String(now)) // first, so a stop between the two only moves the moment later
    store.kvDelete(WAS_OFF)
  }
}

/** When undo was switched on again; 0 when it never was off here. */
export const undoSince = (store: Pick<Kv, 'kvGet'>): number => Number(store.kvGet(SINCE) ?? 0)
