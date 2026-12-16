// The flush: every queued frame goes out in order.

import { overFrameLimit } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'

type LiveSends = Map<string, (sent: boolean) => void>

export function createOutboxFlush(c: SocketCtx) {
  const { meta, store, flushRetryMs, writtenOn } = c

  // Each pass takes the callers whose newly saved entries are in its snapshot.
  let liveSends: LiveSends = new Map()
  let mergedConnection = 0

  function flushNewEntry(clientMsgId: string): Promise<boolean> {
    return new Promise((resolve) => {
      liveSends.set(clientMsgId, resolve)
      void flushOutbox()
    })
  }

  /** A flush on a timer: a good socket may never reconnect, so a step that failed would otherwise wait for one. */
  function scheduleFlushRetry() {
    if (c.closed) return
    if (c.flushRetryTimer) clearTimeout(c.flushRetryTimer)
    c.flushRetryTimer = setTimeout(() => {
      c.flushRetryTimer = null
      void flushOutbox()
    }, flushRetryMs)
  }

  /** Sends every queued frame. False when the session ended meanwhile. */
  async function sendQueued(began: number, callers: LiveSends): Promise<boolean> {
    for (const e of c.outbox.slice().sort((a, b) => a.order - b.order)) {
      if (!c.canSend()) break
      if (liveSends.has(e.clientMsgId)) continue // saved during the shared read: the next pass has its caller
      if (meta.getState().failed[e.clientMsgId]) continue // waits for the owner's tap
      if (writtenOn.get(e.clientMsgId) === c.connection) continue // already on this connection, waiting for its ack
      // One pressed earlier is still being saved: this one and those after it wait for it. Its own send flushes them; the
      // timer covers a save that fails with nothing else left to do so.
      if ([...c.unsaved].some((u) => u.order < e.order)) {
        scheduleFlushRetry()
        break
      }
      // A frame the relay would drop the connection over (1009) is never sent: an old build could have stored one, and it
      // would otherwise reconnect-and-resend in a loop that blocks every message behind it.
      if (overFrameLimit(e.bytes)) {
        c.markFailed(e.clientMsgId, 'final')
        continue
      }
      // Written before, never acked, and old enough that the dedupe memory is gone: sending it again could reach the agent
      // twice, and not sending it would lose it. So it waits for the owner, who is told, and a tap sends it again.
      if (!e.tapped && c.mayAlreadyBeDelivered(e)) {
        c.holdAsAmbiguous(e)
        continue
      }
      try {
        const sent = await c.sendEntry(e.clientMsgId, began)
        callers.get(e.clientMsgId)?.(sent)
      } catch (err) {
        if (c.epoch !== began) return false
        // A new send gets one automatic retry. A failed replay waits for the owner's tap.
        if (callers.has(e.clientMsgId)) scheduleFlushRetry()
        else c.sendFailed(e, err)
        continue
      }
      if (c.epoch !== began) return false
    }
    return true
  }

  async function flushOutbox() {
    if (c.flushing) {
      c.flushAgain = true
      return
    }
    const callers = liveSends
    liveSends = new Map()
    c.flushing = true
    const began = c.epoch
    try {
      if (!c.canSend() || !store.getState().devicePinned) return
      const connection = c.connection
      if (mergedConnection !== connection) {
        try {
          await c.mergeSharedOutbox()
          mergedConnection = connection
        } catch {
          // A failed read must not strand the local queue or wait for another reconnect.
          if (c.epoch === began) scheduleFlushRetry()
        }
        if (c.epoch !== began || c.connection !== connection || !c.canSend() || !store.getState().devicePinned) return
      }
      if (!(await sendQueued(began, callers))) return
      c.refreshQueued()
    } finally {
      // A skipped entry or a closed socket leaves the message queued. Sent callers have already settled.
      for (const resolve of callers.values()) resolve(false)
      c.flushing = false
      // A flush asked for while this one ran is for the connection that is current now, even if this one began before a
      // close and a start: it must not be dropped with the old epoch.
      if (c.flushAgain) {
        c.flushAgain = false
        void flushOutbox()
      }
    }
  }

  c.flushOutbox = flushOutbox
  c.flushNewEntry = flushNewEntry
}
