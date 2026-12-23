// The flush: every queued frame goes out in order. One pass runs at a time and is the only thing that writes a queued
// frame, and it reads the queue as it is at each step: a new message, a tap on Retry and a reconnect all only ask for a pass.

import { overFrameLimit } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import type { NewSend } from './socket-types.ts'

export function createOutboxFlush(c: SocketCtx) {
  const { meta, newSends, store, flushRetryMs, writtenOn } = c

  let mergedConnection = 0

  /** Asks for a pass. Settles when the message is written, when its first write fails, or when no pass is left to take it. */
  function flushNewSend(send: NewSend): Promise<void> {
    return new Promise((resolve) => {
      send.answer = resolve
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

  /** Sends every queued frame, for as long as `live` holds: the session and the socket are the ones the pass began on. */
  async function sendQueued(began: number, live: () => boolean) {
    const seen = new Set<string>()
    while (live()) {
      const e = c.outbox.find((x) => !seen.has(x.clientMsgId)) // the queue is kept in order
      if (!e) return
      seen.add(e.clientMsgId)
      if (meta.getState().failed[e.clientMsgId]) {
        c.tellThreadGone(e) // it failed while its thread was there, and the thread was deleted since
        continue // waits for the owner's tap
      }
      if (writtenOn.get(e.clientMsgId) === c.connection) continue // already on this connection, waiting for its ack
      // One pressed earlier is still being saved: this one and those after it wait for it. Its own send flushes them; the
      // timer covers a save that fails with nothing else left to do so.
      if ([...c.unsaved].some((u) => u.order < e.order)) {
        scheduleFlushRetry()
        return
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
      const send = newSends.get(e.clientMsgId)
      try {
        if (!(await c.sendEntry(e.clientMsgId, began, live)) || !send) continue
        send.written = true
      } catch (err) {
        if (!live()) return // not a failure of the message: the pass for the next socket sends it
        // A new send gets one automatic retry. A failed replay waits for the owner's tap.
        if (!send || send.retried) {
          c.sendFailed(e, err)
          continue
        }
        send.retried = true
        scheduleFlushRetry()
      }
      send.answer?.()
    }
  }

  async function flushOutbox() {
    if (c.flushing) {
      c.flushAgain = true
      return
    }
    c.flushing = true
    const began = c.epoch
    try {
      if (!c.canSend() || !store.getState().devicePinned) return
      const connection = c.connection
      const live = () => c.epoch === began && c.connection === connection && c.canSend()
      if (mergedConnection !== connection) {
        try {
          await c.mergeSharedOutbox()
          mergedConnection = connection
        } catch {
          // A failed read must not strand the local queue or wait for another reconnect.
          if (c.epoch === began) scheduleFlushRetry()
        }
        if (!live() || !store.getState().devicePinned) return
      }
      await sendQueued(began, live)
      if (c.epoch === began) c.refreshQueued()
    } finally {
      c.flushing = false
      // A flush asked for while this one ran is for the connection that is current now, even if this one began before a
      // close and a start: it must not be dropped with the old epoch.
      if (c.flushAgain) {
        c.flushAgain = false
        void flushOutbox()
      } else for (const send of newSends.values()) send.answer?.() // a skipped entry or a closed socket: it stays queued
    }
  }

  c.flushOutbox = flushOutbox
  c.flushNewSend = flushNewSend
}
