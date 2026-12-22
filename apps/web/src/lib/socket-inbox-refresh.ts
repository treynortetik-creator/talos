// The inbox lists asked again after a change to an item this device does not list (moved out of socket-inbox.ts, unchanged).
import type { InboxItemT } from '@talos-app/protocol'
import type { SocketCtx } from './socket-ctx.ts'

export function createInboxRefresh(c: SocketCtx) {
  let refreshing = false
  let refreshAgain = false
  /**
   * An `inbox.update` named an item this device does not list: restored from Done on another device, after a refresh here
   * dropped the done row. The frame has only the id and state, so both lists are asked again (#1636). Updates that come
   * while they are on the way, `done` ones too (the answer may predate them), share one more round.
   */
  return async function refreshUnlisted(state: InboxItemT['state'] | undefined) {
    // Finished (or only re-prioritised) and not listed: nothing to show, unless the tab counts hold rows this device never
    // listed (offsets from the relay's counts): then the change moved one of them, and only the relay knows which.
    if ((state === 'done' || state === undefined) && !refreshing) {
      const o = c.store.getState().inboxCountOffsets
      if (!o || (o.priority === 0 && o.other === 0)) return
    }
    refreshAgain = true
    if (refreshing) return
    refreshing = true
    while (refreshAgain && !c.closed) {
      refreshAgain = false
      try {
        await c.client.api.inbox('priority')
        await c.client.api.inbox('other')
      } catch {} // the next inbox load corrects it
    }
    refreshing = false
  }
}
