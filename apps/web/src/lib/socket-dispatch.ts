// Frame dispatch: one parsed relay frame goes to its handler (socket-frames-*.ts), then to the listeners. Also the
// system rows and the stored-owner-frame helper those handlers reach.
import { type Frame, type MessageT, ownerMessageFromFrame, parseFrame } from '@talos-app/protocol'
import type { SocketCtx } from './socket-ctx.ts'
import { onAppUpdate, onCardCreate, onCardUpdate, onInboxItem, onInboxUpdate } from './socket-frames-cards.ts'
import { onCatchupBatch, onCatchupReset, onCatchupSummary, onHistoryPage, onReady } from './socket-frames-catchup.ts'
import { onMessageStored, onQuietLines, onReceipt, onReply, onTranscript } from './socket-frames-chat.ts'
import type { FrameContext } from './socket-frames-context.ts'
import { onAck, onDevicePinned, onError } from './socket-frames-delivery.ts'
import {
  onConfigSync,
  onPresence,
  onStatus,
  onThreadArchive,
  onThreadRead,
  onThreadUnread,
  onThreadUpsert,
} from './socket-frames-threads.ts'
import { createUnknownNotes } from './unknownFrames.ts'

export function createSocketDispatch(c: SocketCtx) {
  const {
    configWaiters,
    contextRequests,
    historyAsked,
    historyErrors,
    historyGen,
    historyWaiters,
    latestRequests,
    lostIds,
    mediaFetchIds,
    now,
    pending,
    set,
    settleConfig,
    store,
  } = c

  // ---- applying frames -----------------------------------------------------------------------------------------
  function applyFrame(frame: Frame, isCatchup = false) {
    switch (frame.type) {
      case 'ready':
        return onReady(frameCtx, frame)
      case 'message.stored':
        return onMessageStored(frameCtx, frame, isCatchup)
      case 'reply':
        return onReply(frameCtx, frame, isCatchup)
      case 'transcript':
        return onTranscript(frameCtx, frame)
      case 'receipt':
        return onReceipt(frameCtx, frame)
      case 'quiet.lines':
        return onQuietLines(frame)
      case 'status':
        return onStatus(frameCtx, frame)
      case 'presence':
        return onPresence(frameCtx, frame)
      case 'card.create':
        return onCardCreate(frameCtx, frame)
      case 'card.update':
        return onCardUpdate(frameCtx, frame)
      case 'inbox.item':
        return onInboxItem(frameCtx, frame, isCatchup)
      case 'inbox.update':
        return onInboxUpdate(frameCtx, frame)
      case 'thread.upsert':
        return onThreadUpsert(frameCtx, frame)
      case 'thread.archive':
        return onThreadArchive(frameCtx, frame)
      case 'thread.read':
        return onThreadRead(frameCtx, frame)
      case 'thread.unread':
        return onThreadUnread(frameCtx, frame)
      case 'config.sync':
        return onConfigSync(frameCtx, frame, isCatchup)
      case 'catchup.batch':
        return onCatchupBatch(frameCtx, frame)
      case 'catchup.reset':
        return onCatchupReset(frameCtx, frame)
      case 'catchup.summary':
        return onCatchupSummary(frameCtx, frame)
      case 'history.page':
        return onHistoryPage(frameCtx, frame)
      case 'app.update':
        return onAppUpdate(frameCtx, frame)
      case 'device.pinned':
        return onDevicePinned(frameCtx, frame)
      case 'ack':
        return onAck(frameCtx, frame)
      case 'error':
        return onError(frameCtx, frame)
      default:
        return
    }
  }

  /** A frame type or card kind from a newer build: one plain note in the thread, never more than once (unknownFrames.ts). */
  const noteUnknown = createUnknownNotes(
    (text, id, threadId) => addSystemRow(text, id, threadId),
    // Only a thread in the thread list counts. A key that merely has rows may have come from a peer's invented id.
    (threadId) => store.getState().threads.some((t) => t.id === threadId),
  )

  function findMessage(id: string): MessageT | undefined {
    for (const list of Object.values(store.getState().messages)) {
      const m = list.find((x) => x.id === id)
      if (m) return m
    }
    return undefined
  }

  /** `at` is the time the notice is about (an error frame's own time); without it the notice is stamped now. */
  function addSystemRow(text: string, id: string, threadId?: string, at?: string) {
    const thread = threadId ?? store.getState().config?.default_thread ?? 'general'
    c.upsertMessage({
      id: `m_${id}`, // an update note's id is `unknown-...`: see UPDATE_NOTE_ID_PREFIX
      thread_id: thread,
      author: 'system',
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: at ?? new Date(now()).toISOString(),
    })
  }

  /** A stored owner frame in a catch-up batch (this device's or another's) becomes an owner message. */
  function applyStoredOwnerFrame(raw: Record<string, unknown>) {
    // Validate against the app->relay schema first: a malformed or old-version frame is skipped, never rendered.
    const parsed = parseFrame(raw, { direction: 'app_to_relay' })
    if (!parsed.ok || parsed.frame.type !== 'message') return
    const seq = (raw.relay as { seq?: number } | undefined)?.seq
    const id = String(raw.client_msg_id)
    if (findMessage(id)) {
      if (seq !== undefined) c.patchMessage(id, (m) => ({ ...m, seq }))
      return
    }
    // The relay's own stamp is the time a live copy carries; the frame's signed `ts` is the fallback for a frame without a
    // readable one, and now the last resort. A stamp that is not a time is never shown as one.
    const readable = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v))
    const receivedAt = (raw.relay as { received_at?: unknown } | undefined)?.received_at
    const created_at = readable(receivedAt) ? receivedAt : readable(raw.ts) ? raw.ts : new Date(now()).toISOString()
    c.upsertMessage(ownerMessageFromFrame(parsed.frame, { ...(seq !== undefined ? { seq } : {}), created_at }))
    if (seq !== undefined) set((s) => ({ lastSeq: Math.max(s.lastSeq, seq) }))
  }

  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)

  /** What the frame handlers (socket-frames-*.ts) reach here. Built once. A `let` that is reassigned below is read through a function. */
  const frameCtx: FrameContext = {
    store,
    set,
    batch: c.batch,
    now,
    lostIds,
    ackedRefs: c.ackedRefs,
    patchMessage: c.patchMessage,
    upsertMessage: c.upsertMessage,
    upsertCard: c.upsertCard,
    withSeq: c.withSeq,
    bumpSeq: c.bumpSeq,
    advanceSeq: c.advanceSeq,
    holdSeq: c.holdSeq,
    dropHeldSeq: () => {
      c.seqHold = { open: false, held: 0 }
    },
    bumpUnread: c.bumpUnread,
    noteUnreadSeq: c.noteUnreadSeq,
    forgetUnreadSeqs: c.forgetUnreadSeqs,
    findMessage,
    clearFailed: c.clearFailed,
    markFailed: c.markFailed,
    addSystemRow,
    emit: c.emit,
    settleConfig,
    configWaiters,
    appliedSync: c.appliedSync,
    mediaFetchIds,
    pending,
    historyGen,
    historyAsked,
    contextRequests,
    latestRequests,
    historyWaiters,
    historyErrors,
    inboxSettled: c.inboxSettled,
    refreshUnlisted: c.refreshUnlisted,
    onAcked: c.onAcked,
    flushOutbox: c.flushOutbox,
    flushReads: () => c.flushReads(),
    dispatch,
    send: c.send,
    isRecord,
    applyStoredOwnerFrame,
    noteUnknown,
    getKey: () => c.key,
    getOutbox: () => c.outbox,
    getResetGen: () => c.resetGen,
    bumpResetGen: () => {
      c.resetGen++
    },
  }

  function dispatch(frame: Frame, isCatchup = false) {
    applyFrame(frame, isCatchup)
    // A replay still reaches the listeners (the stores need the data), marked, so a banner or a pet reaction can skip it.
    c.emit(frame.type, frame as unknown as Record<string, unknown>, isCatchup ? { catchup: true } : undefined)
  }

  c.addSystemRow = addSystemRow
  c.dispatch = dispatch
  c.noteUnknown = noteUnknown
}
