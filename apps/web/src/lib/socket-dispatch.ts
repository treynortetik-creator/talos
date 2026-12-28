// Frame dispatch: one parsed relay frame goes to its handler (socket-frames-*.ts), then to the listeners. Also the
// system rows and the stored-owner-frame helper those handlers reach.
import { type Frame, goneThreadNotes, type MessageT, ownerMessageFromFrame, parseFrame } from '@talos-app/protocol'
import { onCatchupSnapshot } from './socket-catchup-snapshot.ts'
import { MAYBE_DELIVERED } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import { onAppUpdate, onCardCreate, onCardUpdate, onInboxItem, onInboxUpdate } from './socket-frames-cards.ts'
import { onCatchupBatch, onCatchupReset, onCatchupSummary, onHistoryPage, onReady } from './socket-frames-catchup.ts'
import {
  onMessageStored,
  onQuietLines,
  onReceipt,
  onReply,
  onReplyPartial,
  onTranscript,
} from './socket-frames-chat.ts'
import type { FrameContext } from './socket-frames-context.ts'
import { onAck, onDevicePinned, onError } from './socket-frames-delivery.ts'
import {
  onConfigSync,
  onPresence,
  onStatus,
  onThreadArchive,
  onThreadRead,
  onThreadSleep,
  onThreadUnread,
  onThreadUpsert,
} from './socket-frames-threads.ts'
import type { LostMessageRow, OutboxEntry } from './socket-types.ts'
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
      case 'reply.partial':
        return onReplyPartial(frameCtx, frame)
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
      case 'thread.sleep':
        return onThreadSleep(frameCtx, frame)
      case 'config.sync':
        return onConfigSync(frameCtx, frame, isCatchup)
      case 'catchup.batch':
        return onCatchupBatch(frameCtx, frame)
      case 'catchup.reset':
        return onCatchupReset(frameCtx, frame)
      case 'catchup.summary':
        return onCatchupSummary(frameCtx, frame)
      case 'catchup.snapshot':
        return onCatchupSnapshot(frameCtx, frame)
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

  /**
   * True when the thread was deleted: a row there is on no screen. Before this page's first `ready` the list is the saved one,
   * which can be older than the thread, so nothing is known to be gone yet.
   */
  const threadGone = (threadId: string): boolean => {
    const { threads, readySeq } = store.getState()
    return readySeq !== undefined && threads.length > 0 && !threads.some((t) => t.id === threadId)
  }

  /**
   * A notice for a thread that is gone goes to the default thread.
   * `at` is the time the notice is about (an error frame's own time); without it the notice is stamped now.
   */
  function addSystemRow(text: string, id: string, threadId?: string, at?: string) {
    const known = threadId !== undefined && !threadGone(threadId) ? threadId : undefined
    const thread = known ?? store.getState().config?.default_thread ?? 'general'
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

  /** Says that a message did not get through. In a thread that is gone its row cannot be read, so the note carries the words. */
  function addLostMessageRow({ text, id, threadId, bytes, at }: LostMessageRow) {
    if (!threadGone(threadId)) return addSystemRow(text, id(0), threadId, at)
    let lost: Record<string, unknown> = {}
    try {
      const f: unknown = JSON.parse(bytes)
      if (isRecord(f)) lost = f
    } catch {} // the note still says what happened
    const from = at ? Date.parse(at) : now()
    goneThreadNotes(text, lost).forEach((note, part) => {
      addSystemRow(note, id(part), threadId, new Date(from + part).toISOString())
    })
  }

  /**
   * For a message still in the queue that will not go out without the owner: if its thread is gone, says so in the default
   * thread with the words, once however often it is asked. False when the thread is there, where the row speaks for itself.
   * `markFailed` asks for every failure; a caller that knows more than "not sent" asks first, with its own `text`.
   */
  function tellThreadGone(e: OutboxEntry, text?: string): boolean {
    if (!threadGone(e.threadId)) return false
    const id = (part: number) => `unsent_${e.clientMsgId}${part > 0 ? `_${part}` : ''}`
    if (findMessage(`m_${id(0)}`)) return true
    const what = text ?? (e.writtenAt === null ? 'A message was not sent.' : MAYBE_DELIVERED)
    addLostMessageRow({ text: what, id, threadId: e.threadId, bytes: e.bytes })
    return true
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
    const row = {
      ...ownerMessageFromFrame(parsed.frame, { ...(seq !== undefined ? { seq } : {}), created_at }),
    }
    // what `ready` said about a message this device had not seen yet: the builder says 'sent', but a message the relay listed in
    // `ready.not_delivered` did not reach the agent, and one in `ready.waiting` waits for its device to be paired
    const known = lostIds.has(id) ? 'not_delivered' : c.waitingIds.has(id) ? 'waiting' : undefined
    c.upsertMessage(known ? { ...row, receipt: known } : row)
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
    waitingIds: c.waitingIds,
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
    awaitCatchup: c.awaitCatchup,
    bumpUnread: c.bumpUnread,
    noteUnreadSeq: c.noteUnreadSeq,
    forgetUnreadSeqs: c.forgetUnreadSeqs,
    findMessage,
    clearFailed: c.clearFailed,
    markFailed: c.markFailed,
    addSystemRow,
    addLostMessageRow,
    tellThreadGone,
    emit: c.emit,
    settleConfig,
    configWaiters,
    appliedSync: c.appliedSync,
    listed: c.listed,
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
    keepQueuedInbox: c.keepQueuedInbox,
    onAcked: c.onAcked,
    flushOutbox: c.flushOutbox,
    flushReads: () => c.flushReads(),
    flushMediaFetches: () => c.flushMediaFetches(),
    forgetSentReads: c.forgetSentReads,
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
  c.addLostMessageRow = addLostMessageRow
  c.tellThreadGone = tellThreadGone
  c.dispatch = dispatch
  c.noteUnknown = noteUnknown
}
