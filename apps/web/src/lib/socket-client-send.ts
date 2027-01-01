// The client methods that send, retry and discard messages.

import { askAgainMessageId, newId } from '@talos-app/protocol'
import { NotSentError, TalosClientError } from './client.ts'
import { MAX_MESSAGE_CHARS, overFrameLimit } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import type { OutboxEntry, SocketClient } from './socket-types.ts'

export function createClientSend(
  c: SocketCtx,
): Pick<
  SocketClient,
  'outboxSize' | 'retryMessage' | 'holdMessage' | 'discardMessage' | 'fetchMedia' | 'onFrame' | 'sendMessage'
> {
  const { discarding, listeners, meta, now, set, store, writtenOn } = c
  return {
    outboxSize: () => c.outbox.length,
    retryMessage(clientMsgId) {
      const e = c.outbox.find((x) => x.clientMsgId === clientMsgId)
      if (!e) return
      if (overFrameLimit(e.bytes)) return // can never succeed: the owner can Edit or Delete it
      if (meta.getState().failed[clientMsgId]) writtenOn.delete(clientMsgId) // refused on this socket: it may go again
      c.clearFailed(clientMsgId)
      c.refreshQueued()
      // The owner's tap decides, even for one that may already be delivered: that one is signed again and sent. The tap is
      // kept with the message and the flush sends it, now or once there is a link.
      c.keepTap(clientMsgId)
      void c.flushOutbox()
    },
    holdMessage(clientMsgId) {
      return c.withEntryLock(clientMsgId, async () => {
        const entry = c.outbox.find((e) => e.clientMsgId === clientMsgId)
        if (!entry) throw new Error('Message left the queue')
        if (!entry.held) c.markFailed(clientMsgId, 'retry')
        // markFailed saves the hold best-effort. Before copying the text, verify it survived.
        const saved = await c.storage.get<OutboxEntry>('outbox', entry.id)
        if (!saved?.held || saved.clientMsgId !== clientMsgId) throw new Error('Message still waiting')
      })
    },
    async discardMessage(clientMsgId) {
      // Flagged first, so a flush half way through this message writes nothing more; then it waits for that step to end.
      const waiting = c.outbox.some((e) => e.clientMsgId === clientMsgId && e.files)
      discarding.add(clientMsgId)
      if (c.pendingUpload?.id === clientMsgId) c.pendingUpload.controller.abort()
      try {
        await c.withEntryLock(clientMsgId, async () => {
          for (const e of c.outbox.filter((x) => x.clientMsgId === clientMsgId)) {
            // The stored copy goes first and must be confirmed: until it is, the entry stays in memory, so a second try
            // finds it and deletes it again, and a reload cannot send what the owner threw away.
            await c.storage.del('outbox', e.id)
            await c.dropFromOutbox(e.id)
          }
        })
      } catch (err) {
        // Not deleted: the message stays on screen as failed, so the owner can see it and tap Delete again.
        if (c.outbox.some((x) => x.clientMsgId === clientMsgId)) c.markFailed(clientMsgId, 'retry')
        throw err
      } finally {
        discarding.delete(clientMsgId)
      }
      c.clearFailed(clientMsgId)
      set((st) => ({
        messages: Object.fromEntries(
          Object.entries(st.messages).map(([t, list]) => [t, list.filter((m) => m.id !== clientMsgId)]),
        ),
      }))
      c.refreshQueued()
      // saved at once: from an older cache the row would come back after a crash, with nothing left that says it was never sent
      const saved = c.saveCacheNow().catch(() => {})
      if (waiting) await saved
      void c.flushOutbox() // what waited behind it can go
    },
    fetchMedia(mediaId) {
      void c.fetchMediaSigned(mediaId)
    },
    onFrame(type, listener) {
      const s = listeners.get(type) ?? new Set()
      s.add(listener as never)
      listeners.set(type, s)
      return () => void s.delete(listener as never)
    },
    async sendMessage({
      handsfree,
      threadId,
      text,
      attachments = [],
      waitingFiles,
      draft,
      refs,
      replyTo,
      shareContent,
      intent,
      runBlock,
      runWhere,
      requireLive,
      aboutCard,
      sameId,
    }) {
      // Checked before anything is stored: a retry of a message the protocol can never accept would fail forever.
      if (text.length > MAX_MESSAGE_CHARS)
        throw new TalosClientError(
          'too_large',
          `That message is ${text.length.toLocaleString('en-US')} characters. The limit is ${MAX_MESSAGE_CHARS.toLocaleString('en-US')}.`,
        )
      if (requireLive && !(store.getState().devicePinned && c.canSend()))
        throw new NotSentError('mac_offline', "You're offline.")
      const clientMsgId = sameId ?? (aboutCard ? askAgainMessageId(aboutCard) : newId('m'))
      if (sameId && c.rowsOf(store.getState().messages, threadId).some((m) => m.id === sameId))
        return { clientMsgId, state: c.outbox.some((e) => e.clientMsgId === sameId) ? 'queued' : 'sent' }
      const owned = attachments.map(c.ownerAttachment)
      c.upsertMessage({
        id: clientMsgId,
        thread_id: threadId,
        author: 'owner',
        kind: 'text',
        text,
        format: 'plain',
        attachments,
        ...(refs ? { refs } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(shareContent ? { share_content: shareContent } : {}),
        via: handsfree ? 'voice' : 'app',
        created_at: new Date(now()).toISOString(),
      })
      const fields: Record<string, unknown> = { text, attachments: owned }
      if (handsfree) fields.handsfree = handsfree
      if (refs) fields.refs = refs
      if (shareContent) fields.share_content = shareContent
      if (replyTo) fields.reply_to = replyTo
      if (intent) fields.intent = intent
      if (runBlock) fields.run_block = runBlock
      if (runWhere) fields.run_where = runWhere
      try {
        return await c.enqueue('message', threadId, clientMsgId, fields, waitingFiles, draft)
      } catch (e) {
        // Nothing was queued: the row shown for it goes too, and the caller gets the words back.
        set((st) => ({
          messages: { ...st.messages, [threadId]: c.rowsOf(st.messages, threadId).filter((m) => m.id !== clientMsgId) },
        }))
        throw e
      }
    },
  }
}
