// Answers to what this device sent: the device pin, acks and errors.
// Handlers of the frame switch in socket-dispatch.ts, which dispatches to them. Each reads the closure through ctx.
import { type FrameOf, refusedMessageNote, refusedMessageNoteId } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import { requestReplay } from './socket-frames-catchup.ts'
import type { FrameContext } from './socket-frames-context.ts'

export function onDevicePinned(ctx: FrameContext, frame: FrameOf<'device.pinned'>): void {
  const { set, flushOutbox } = ctx
  const key = ctx.getKey()
  if (key && frame.device_id === key.deviceId) {
    const { devicePinned, lastSeq, catchingUp } = ctx.store.getState()
    set(() => ({ devicePinned: frame.ok }))
    if (frame.ok) {
      if (!devicePinned && lastSeq === 0 && catchingUp) requestReplay(ctx)
      void flushOutbox()
      ctx.flushMediaFetches() // so do the files asked for before it
      ctx.flushReads() // read marks wait for the pin too
    }
  }
}

export function onAck(ctx: FrameContext, frame: FrameOf<'ack'>): void {
  const { pending, onAcked, emit } = ctx
  // `lastSeq` only advances from stored frames (message.stored, replies, catch-up batches), never from an ack: an
  // ack can carry a seq above catch-up pages that are still arriving, and the next `hello` would skip them.
  // A Save from the schedule form the Mac applied at once (there is no card): the form hears it before its wait ends
  if (frame.applied) emit('ack', frame as unknown as Record<string, unknown>)
  const p = pending.get(frame.ref)
  if (p) {
    clearTimeout(p.timer)
    pending.delete(frame.ref)
    p.resolve(frame.seq)
  }
  void onAcked(frame.ref, frame.seq)
}

/**
 * The time an `error` frame says it was made, for the notice it leaves in a thread. The frame's `ts` is unsigned (a
 * relay or the Mac sets it), so it is believed only when it reads as a time and is not ahead of this device's clock; a
 * notice must never sort into the future. Otherwise the notice is stamped on receipt, as before.
 */
function frameTime(ctx: FrameContext, frame: FrameOf<'error'>): string | undefined {
  const ms = Date.parse(frame.ts)
  return Number.isFinite(ms) && ms <= ctx.now() ? new Date(ms).toISOString() : undefined
}

export function onError(ctx: FrameContext, frame: FrameOf<'error'>): void {
  const { set, markFailed, addSystemRow, addLostMessageRow, emit, settleConfig, mediaFetchIds, pending } = ctx
  const { tellThreadGone, historyErrors, inboxSettled } = ctx
  const at = frameTime(ctx, frame)
  const outbox = ctx.getOutbox()
  if (frame.ref) {
    const fetchedMedia = mediaFetchIds.get(frame.ref)
    if (fetchedMedia !== undefined) {
      // a media.fetch the Mac (or the relay: mac_offline) refused: never a message row, but the file's chip hears it
      // now instead of waiting out its timeout. `media_id` rides along on the same `error` frame for the listeners.
      mediaFetchIds.delete(frame.ref)
      emit('error', { ...frame, media_id: fetchedMedia })
      return
    }
    const failHistory = historyErrors.get(frame.ref)
    if (failHistory) {
      failHistory(new TalosClientError(frame.code, frame.message))
      return
    }
    if (inboxSettled(frame.ref, frame.code === 'internal' ? 'retry' : 'refused')) return
    if (!pending.has(frame.ref) && settleConfig(frame.ref, new TalosClientError(frame.code, frame.message))) return
    const p = pending.get(frame.ref)
    if (p) {
      clearTimeout(p.timer)
      pending.delete(frame.ref)
      p.reject(new TalosClientError(frame.code, frame.message, frame.fields))
    }
    // A server error never deletes a signed frame: it is the only copy of what the owner said.
    const held = outbox.find((x) => x.id === frame.ref)
    if (held) {
      if (frame.code === 'device_not_pinned') {
        set(() => ({ devicePinned: false })) // still queued: it goes out once the device is pinned
        return
      }
      const badSig = frame.code === 'sig_invalid'
      const told = tellThreadGone(
        held,
        badSig
          ? 'A message failed its security check and was not sent.'
          : 'The server refused a message, so it was not sent.',
      )
      markFailed(held.clientMsgId, 'retry')
      if (badSig && !told)
        addSystemRow('A message failed its security check and was kept. Tap it to retry.', frame.id, held.threadId, at)
      return
    }
    // The relay acked this message and the app let go of its signed frame; now the Mac has refused it (an unknown thread,
    // a signing time too far off). The row must not stay "sent": it is marked not delivered and the Mac's reason goes in
    // its thread, or with the words in the default thread when that one was deleted. A relay that stores the refusal sends
    // the same row under the same id, so there is one note either way.
    const refused = ctx.ackedRefs.get(frame.ref)
    if (refused && frame.waiting && frame.code === 'device_not_pinned') {
      // Not refused: the relay keeps it until this device is paired with the Mac. A later refusal still finds its row (ackedRefs).
      const { clientMsgId, threadId } = refused
      if (!ctx.lostIds.has(clientMsgId) && !ctx.waitingIds.has(clientMsgId)) {
        ctx.waitingIds.add(clientMsgId)
        ctx.patchMessage(clientMsgId, (m) => ({ ...m, receipt: 'waiting' as const }))
      }
      addSystemRow(frame.message, frame.id, threadId, frameTime(ctx, frame))
      set(() => ({ devicePinned: false }))
      return
    }
    if (refused) {
      ctx.ackedRefs.delete(frame.ref)
      ctx.lostIds.add(refused.clientMsgId)
      ctx.waitingIds.delete(refused.clientMsgId)
      ctx.patchMessage(refused.clientMsgId, (m) => ({ ...m, receipt: 'not_delivered' as const }))
      addLostMessageRow({
        text: refusedMessageNote(frame.code, frame.message),
        id: (part) => refusedMessageNoteId(frame.id, part).slice(2),
        threadId: refused.threadId,
        bytes: refused.bytes,
        ...(at ? { at } : {}),
      })
      if (frame.code === 'device_not_pinned') set(() => ({ devicePinned: false }))
      return
    }
  }
  if (frame.code === 'device_not_pinned') set(() => ({ devicePinned: false }))
  else if (frame.code === 'sig_invalid')
    addSystemRow(
      'A message failed its security check. Check the thread before sending it again.',
      frame.id,
      undefined,
      at,
    )
}
