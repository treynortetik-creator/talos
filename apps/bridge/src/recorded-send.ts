// Sends a message and keeps it in the Mac's history. The two belong together: a message in the history that was never queued
// reads as said when nobody saw it, and the retry posts a second one.
import { BridgeRefusedError } from './cli-link.ts'
import type { BridgeContext } from './context.ts'
import type { replyFrame } from './frames-out.ts'
import { RelayHttpError } from './relay-http.ts'
import {
  BridgeNotRunningError,
  type DurableResult,
  FrameTooLargeError,
  isDiskFull,
  LiveTransport,
  MainNotAnsweringError,
  OutboxEnqueueError,
  RelayRejectedError,
  SendCancelledError,
} from './transport.ts'

/**
 * The frame itself was refused, so it can never land: the hub or the relay said no, or the relay answered 400 or 413 (it checks
 * a repeated frame id before those, so a frame it already holds never gets them). A 401, 408 or 429 says only that this one
 * request was not stored, while the frame may have landed another way (main's own send of a thread session's post); anything
 * else may have landed too.
 */
function neverDelivered(e: unknown): boolean {
  if (
    e instanceof RelayRejectedError ||
    e instanceof BridgeNotRunningError ||
    e instanceof MainNotAnsweringError ||
    e instanceof SendCancelledError ||
    e instanceof OutboxEnqueueError ||
    e instanceof FrameTooLargeError ||
    e instanceof BridgeRefusedError
  )
    return true
  return e instanceof RelayHttpError && (e.status === 400 || e.status === 413)
}

/**
 * Sends `frame` and stores its message. The live bridge writes the history row and the outbox row in one transaction, so a
 * failure or a crash leaves both or neither. Every other sender has no outbox of its own and stores the message first, so the
 * relay's ack can set its seq.
 *
 * `also` writes what belongs with the message (an app view's row), in that same transaction on the live bridge. The caller
 * undoes it when a frame that was queued is refused later; one that was never queued leaves nothing of it behind.
 *
 * `queuedAfterMs`: see `Transport.sendDurable`.
 *
 * Throws what the send threw. The history row is then gone when it is certain nothing will ever deliver the message; it stays
 * when the frame is in the outbox (still on its way) or may have reached the relay (a timeout, a dropped connection).
 */
export async function sendRecorded(
  ctx: Pick<BridgeContext, 'store' | 'transport' | 'log'>,
  frame: ReturnType<typeof replyFrame>,
  also?: () => void,
  queuedAfterMs?: number,
): Promise<DurableResult> {
  const { message } = frame
  let recorded = false
  const record = () => {
    ctx.store.addMessage(message)
    also?.()
    recorded = true
  }
  /** A full disk must not keep a message from the owner: it goes out without its history row. */
  const recordIfRoom = () => {
    try {
      record()
    } catch (e) {
      if (also || !isDiskFull(e)) throw e
      ctx.log.warn('message not kept in the history', { id: message.id, error: (e as Error).message })
    }
  }
  if (!(ctx.transport instanceof LiveTransport)) recordIfRoom()
  try {
    const r = await ctx.transport.sendDurable(frame, record, queuedAfterMs, !also)
    if (!recorded) recordIfRoom()
    return r
  } catch (e) {
    if (!neverDelivered(e) || ctx.store.outboxGet(frame.id)) {
      if (!recorded) recordIfRoom() // the send's own error is the one to report
    } else {
      try {
        ctx.store.deleteMessage(message.id)
      } catch (err) {
        // the send's own error is the one to report
        ctx.log.warn('unsent message not removed from the history', { id: message.id, error: (err as Error).message })
      }
    }
    throw e
  }
}
