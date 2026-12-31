// Message frames: the stored copy of an owner message, the agent reply, voice transcripts and delivery receipts.
// Handlers of the frame switch in socket-dispatch.ts, which dispatches to them. Each reads the closure through ctx.
import { type FrameOf, isSpokenFollowUp, ownValue, sanitizePaneLines } from '@talos-app/protocol'
import { noteLanded, useLiveReply } from '../features/threads/liveReply.ts'
import { useQuietLines } from '../features/threads/quietLines.ts'
import type { FrameContext } from './socket-frames-context.ts'

export function onMessageStored(ctx: FrameContext, frame: FrameOf<'message.stored'>, isCatchup: boolean): void {
  const { lostIds, waitingIds, upsertMessage, withSeq, bumpSeq, bumpUnread, noteUnreadSeq, findMessage, clearFailed } =
    ctx
  // Reconcile the optimistic row with the relay's stored copy (same id = client_msg_id).
  const prior = findMessage(frame.client_msg_id)
  upsertMessage({
    ...withSeq(frame.message, frame),
    // The bubble keeps the time the owner sent it: the relay's stored copy is stamped when it arrived, which for a message
    // that waited in the outbox is the delivery time, minutes later.
    ...(prior?.author === 'owner' && frame.message.author === 'owner' && prior.created_at
      ? { created_at: prior.created_at }
      : {}),
    ...(lostIds.has(frame.client_msg_id)
      ? { receipt: 'not_delivered' as const }
      : waitingIds.has(frame.client_msg_id)
        ? { receipt: 'waiting' as const }
        : prior?.receipt
          ? { receipt: prior.receipt }
          : { receipt: 'sent' as const }),
  })
  clearFailed(frame.client_msg_id)
  bumpSeq(frame.message.seq !== undefined ? { relay: { seq: frame.message.seq } } : frame)
  // Same rule as the relay's `countsUnread`: a share, or a row the owner did not write (a hook row), is unread. The
  // owner's own message coming back as stored is not.
  if (!prior && (frame.message.via === 'share' || frame.message.author !== 'owner')) {
    const seq = frame.message.seq ?? frame.relay?.seq
    // A catch-up row is in `ready.unread` already: it is remembered (for a read mark that stops below it), not counted.
    if (isCatchup) noteUnreadSeq(frame.message.thread_id, seq)
    else bumpUnread(frame.message.thread_id, seq)
  }
}

export function onReply(ctx: FrameContext, frame: FrameOf<'reply'>, isCatchup: boolean): void {
  const { upsertMessage, withSeq, bumpSeq, bumpUnread, noteUnreadSeq } = ctx
  // the reply that was being written is this message: its row goes in the same update as the message arrives, so no text shows twice
  // (the audio of an earlier reply is not: the next one may be on the screen by then)
  if (frame.message.author === 'agent' && !isSpokenFollowUp(frame.message)) {
    const live = useLiveReply.getState()
    if (ownValue(live.byThread, frame.message.thread_id)) noteLanded(frame.message.thread_id) // the timeline reads this as the row arrives
    live.drop(frame.message.thread_id)
  }
  upsertMessage(withSeq(frame.message, frame))
  bumpSeq(frame)
  // Same rule as the relay's `countsUnread`: any reply that is not silent counts, an agent's or a system notice meant to be
  // seen. Catch-up replays are already counted in `ready.unread`; only live replies bump it. Either way the row is remembered
  // by seq, so a read mark from another device that stops below it leaves it unread.
  if (!frame.silent) {
    if (isCatchup) noteUnreadSeq(frame.message.thread_id, frame.relay?.seq)
    else bumpUnread(frame.message.thread_id, frame.relay?.seq)
  }
}

export function onTranscript(ctx: FrameContext, frame: FrameOf<'transcript'>): void {
  const { patchMessage, bumpSeq } = ctx
  patchMessage(frame.message_id, (m) => ({
    ...m,
    transcript: { text: frame.text, engine: frame.engine, status: frame.status },
  }))
  bumpSeq(frame)
}

/** The last lines of a quiet pane for a notice (an ephemeral frame): kept in memory under the notice's id, cleaned again, never a row. */
export function onQuietLines(frame: FrameOf<'quiet.lines'>): void {
  const lines = sanitizePaneLines(frame.lines)
  if (lines.length > 0) useQuietLines.getState().set(frame.message_id, lines)
}

/** The agent's reply so far (an ephemeral frame): kept in memory under its thread, never a row. `gone`: it will not become a message. */
export function onReplyPartial(ctx: FrameContext, frame: FrameOf<'reply.partial'>): void {
  const live = useLiveReply.getState()
  if (frame.state === 'gone' && frame.suggestion) {
    const { thread_id, key, suggestion } = frame
    ctx.set((s) => {
      const last = ownValue(s.messages, thread_id)?.at(-1)
      if (s.config?.prompt_suggestions !== true || last?.author !== 'agent' || last.id !== key || last.choices)
        return {}
      return { nextMessages: { ...s.nextMessages, [thread_id]: { reply: key, text: suggestion } } }
    })
    return
  }
  if (frame.state === 'gone') live.drop(frame.thread_id, frame.key)
  else {
    // only what was added: to the text it was added to, or not at all (a piece was lost, a catch-up page dropped the row): the whole one is asked for
    const was = frame.onto ? ownValue(live.byThread, frame.thread_id) : undefined
    if (frame.onto && (was?.id !== frame.onto || was.key !== frame.key)) ctx.askWhole(frame.thread_id)
    else live.set(frame.thread_id, frame.key, (was?.text ?? '') + frame.text, Date.now(), frame.id)
  }
}

export function onReceipt(ctx: FrameContext, frame: FrameOf<'receipt'>): void {
  const { lostIds, waitingIds, patchMessage, bumpSeq, findMessage } = ctx
  if (frame.state === 'waiting') {
    // Stored, so a catch-up can bring it after the word that settled the message: it never takes a row back.
    const now = findMessage(frame.message_id)?.receipt
    if (!lostIds.has(frame.message_id) && now !== 'delivered' && now !== 'seen' && now !== 'not_delivered') {
      waitingIds.add(frame.message_id)
      patchMessage(frame.message_id, (m) => ({ ...m, receipt: 'waiting' }))
    }
    bumpSeq(frame)
    return
  }
  waitingIds.delete(frame.message_id)
  if (frame.state === 'not_delivered') lostIds.add(frame.message_id)
  else lostIds.delete(frame.message_id) // the Mac took it after all (its phone was paired again): a stored copy must not turn it back
  patchMessage(frame.message_id, (m) => ({ ...m, receipt: frame.state }))
  // A relay that stores receipts stamps them. One that is the newest stored frame must move `lastSeq`, or every later
  // hello asks for it again. A receipt from a relay that does not store them has no seq and moves nothing.
  bumpSeq(frame)
}
