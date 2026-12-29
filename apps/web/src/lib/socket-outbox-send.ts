// Writing one outbox entry to the socket: re-signing an old frame, the failure messages, and the rule for a message
// that may already be delivered.
import {
  type AttachmentRefT,
  newUlid,
  ORIGINAL_TS_FEATURE,
  RUN_MAX_AGE_MS,
  signOwnerFrame,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { mediaHref, mediaUrl, relayAnswer } from '../features/threads/media.ts'
import { TalosClientError } from './client.ts'
import { HttpError } from './http.ts'
import { holdUntilAck } from './reloadHold.ts'
import {
  DEDUPE_WINDOW_MS,
  MAYBE_DELIVERED,
  overFrameLimit,
  RESIGN_AFTER_MS,
  RunStaleError,
} from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import type { OutboxEntry } from './socket-types.ts'
import { uploadWithStallLimit } from './uploadStall.ts'
import { messageFileLimit } from './waitingFiles.ts'

export function createOutboxSend(c: SocketCtx) {
  const { discarding, queueKeptAt, signedTs, storage, store, writtenOn } = c

  /** The saved signature covers the local ids and hashes. Only the relay's checked references go on the wire. */
  async function finishFiles(e: OutboxEntry, live: () => boolean): Promise<OutboxEntry | undefined> {
    const { files, ...plain } = e
    if (!files) return e
    const key = c.key
    const frame = JSON.parse(e.bytes)
    if (
      !key ||
      frame.type !== 'message' ||
      frame.client_msg_id !== e.clientMsgId ||
      !Array.isArray(frame.pending_media) ||
      !(await verifyOwnerFrame(frame, key.publicJwk))
    )
      throw new Error('Invalid queued message')
    const { pending_media, ...fields } = frame
    const attachments: AttachmentRefT[] = [...frame.attachments]
    const current = () => live() && c.key === key && store.getState().devicePinned && !discarding.has(e.clientMsgId)
    if (!current()) return
    const uploaded = c.uploaded.get(e.clientMsgId) ?? new Map<string, AttachmentRefT>()
    c.uploaded.set(e.clientMsgId, uploaded)
    const controller = new AbortController()
    c.pendingUpload = { id: e.clientMsgId, controller }
    // A second tab can have discarded this message during sleep or during an upload.
    const stillHere = async () => {
      const saved = await storage.get<OutboxEntry>('outbox', e.id)
      if (!current()) return false
      if (saved) return true
      c.outbox = c.outbox.filter((x) => x.id !== e.id)
      c.refreshQueued()
      await c.removeUnsentRows(new Set([e.clientMsgId]))
      return false
    }
    try {
      let failure: { error: unknown } | undefined
      for (const [i, id] of pending_media.entries()) {
        const index = attachments.findIndex((a) => a.media_id === id)
        const a = attachments[index]
        const file = files[id]
        if (!a || !file || a.size !== file.size) throw new Error('Missing attachment')
        if (!(await stillHere())) return
        c.set(() => ({ fileProgress: { id: e.clientMsgId, current: i + 1, total: pending_media.length } }))
        try {
          let confirmed = uploaded.get(id)
          if (confirmed) {
            const res = await relayAnswer(mediaHref(mediaUrl(id)), controller.signal, c.opts.fetchImpl)
            if (!(await stillHere())) return
            if (
              res?.status !== 200 ||
              res.redirected ||
              res.headers.get('etag') !== `"${a.sha256}"` ||
              res.headers.get('content-length') !== String(a.size)
            )
              confirmed = undefined
          }
          const ref = await uploadWithStallLimit(
            { uploadMedia: (blob, m) => c.uploadMediaNow(blob, m, confirmed) },
            file,
            {
              name: file.name,
              uploadId: id,
              expectedHash: a.sha256,
              signal: controller.signal,
            },
          )
          attachments[index] = c.ownerAttachment(ref)
          if (ref.media_id === id) uploaded.set(id, attachments[index])
        } catch (err) {
          if (
            controller.signal.aborted ||
            !c.isOnline() ||
            (err instanceof HttpError && [401, 403, 429, 507].includes(err.status))
          )
            throw err
          failure ??= { error: err }
        }
      }
      // Keep the complete signed message for Retry. Successful uploads reuse their original ids.
      if (failure) throw failure.error
      const bytes = JSON.stringify(await signOwnerFrame({ ...fields, attachments }, key.privateKey))
      if (overFrameLimit(bytes)) throw new Error('Message too large')
      if (!(await stillHere())) return
      c.patchMessage(e.clientMsgId, (m) => ({ ...m, attachments }))
      return { ...plain, bytes }
    } catch (err) {
      // A wake after a long sleep can leave the old HTTP request frozen even on a working socket.
      if (controller.signal.aborted) throw new TypeError('Interrupted')
      throw err
    } finally {
      c.set(() => ({ fileProgress: undefined }))
      delete c.pendingUpload
    }
  }

  /**
   * Signs again if old, saves the written mark and writes to the socket, as one step under the message's lock. Nothing is
   * written if the message was discarded or acked meanwhile, or once `live` says the caller's socket is not the current one.
   * True when it went to the socket. Only the flush pass calls this: one writer, so one order.
   */
  function sendEntry(clientMsgId: string, began: number, live: () => boolean): Promise<boolean> {
    return c.withEntryLock(clientMsgId, async () => {
      const cur = c.outbox.find((x) => x.clientMsgId === clientMsgId)
      if (!live() || !cur || discarding.has(clientMsgId)) return false
      // A message may have waited offline through a downgrade. Keep the original for Retry.
      if (JSON.parse(cur.bytes).attachments?.length > messageFileLimit(store.getState()))
        throw new TalosClientError('too_large', 'Only 10 files fit in one message until you update.')
      const ready = cur.files ? await finishFiles(cur, live) : cur
      if (!ready || !live() || !store.getState().devicePinned || discarding.has(clientMsgId)) return false
      const fresh = await freshEntry(ready, cur.tapped === true, began)
      if (!live() || discarding.has(clientMsgId)) return false
      const marked = await c.markWritten(fresh, began)
      if (cur.files) c.refreshQueued()
      if (!live() || !store.getState().devicePinned || discarding.has(clientMsgId)) return false
      c.ws?.send(marked.bytes)
      c.noteOwnerSend() // after the write: a dead link found now replaces the socket and this goes out again on the next
      writtenOn.set(clientMsgId, c.connection)
      holdUntilAck(clientMsgId) // in flight on this socket until the relay's ack (or the socket goes)
      return true
    })
  }

  /** A send that could not be prepared. */
  function sendFailed(e: OutboxEntry, err: unknown) {
    if (err instanceof RunStaleError) {
      // A Run that was written to a socket before may have reached the Mac and run; one that never was did not.
      const what = err.written
        ? 'A Run waited more than a day and its delivery was never confirmed, so it may already have run.'
        : 'A Run waited more than a day and was not sent.'
      // It leaves the queue below, so in a deleted thread (its Run button is gone too) this line is the only copy of the words.
      const told = c.tellThreadGone(e, what)
      c.markFailed(e.clientMsgId, 'final')
      const next = err.written ? 'Check before you ask for it again.' : 'If you still want it, tap Run again.'
      if (!told) c.addSystemRow(`${what} ${next}`, `run_stale_${e.clientMsgId}`, e.threadId)
      // It will never go: told once, and out of the queue (and its count), so a reload does not post the notice again as new.
      // The line with its words is saved first; if that fails it stays queued, and the next open says it again.
      const saved = told ? c.saveCacheNow() : Promise.resolve()
      void saved.then(() => c.dropFromOutbox(e.id)).catch(() => {})
      return
    }
    c.markFailed(e.clientMsgId, 'retry')
  }

  function holdAsAmbiguous(e: OutboxEntry) {
    const told = c.tellThreadGone(e, MAYBE_DELIVERED)
    c.markFailed(e.clientMsgId, 'retry')
    if (!told) c.addSystemRow(`${MAYBE_DELIVERED} Tap it to send it again.`, `ambiguous_${e.clientMsgId}`, e.threadId)
  }

  /** Keeps the owner's tap with the entry until it is sent, so no flush, reconnect or reload holds it as ambiguous again. */
  function keepTap(clientMsgId: string) {
    const e = c.outbox.find((x) => x.clientMsgId === clientMsgId)
    if (!e || !mayAlreadyBeDelivered(e)) return
    const next: OutboxEntry = { ...e, tapped: true }
    c.outbox = c.outbox.map((x) => (x.id === e.id ? next : x))
    void storage.put('outbox', next.id, next).catch(() => {})
  }

  /** True when this entry was written to a socket (or may have been) longer ago than the relay and the Mac remember ids. */
  function mayAlreadyBeDelivered(e: OutboxEntry): boolean {
    if (e.writtenAt === null) return false // never written: nothing can have been delivered
    // an older build did not record it: the signing time is the earliest it could have been written
    const wrote = e.writtenAt === undefined ? c.signedAtOf(e.bytes) : e.writtenAt
    return Number.isFinite(wrote) ? Date.parse(signedTs()) - wrote > DEDUPE_WINDOW_MS : true
  }

  /**
   * The Mac refuses a signature older than 8 days. A message that waited that long (a session that expired while the
   * phone sat idle, say) is signed again, with a new frame id and time but the same client message id, by the same device
   * key, before it is sent. The relay and the Mac both drop a repeat of a client message id, so a message the Mac already
   * has is not delivered twice. Anything younger goes out with its original bytes.
   */
  async function freshEntry(e: OutboxEntry, restart: boolean, began: number): Promise<OutboxEntry> {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(e.bytes) as Record<string, unknown>
    } catch {
      return e
    }
    const signedAt = typeof parsed.ts === 'string' ? Date.parse(parsed.ts) : Number.NaN
    // A message signed again has a new `ts`, so its age is counted from `original_ts` (the first signing) when it has one,
    // and this runs before the early return below.
    const firstSigned = typeof parsed.original_ts === 'string' ? Date.parse(parsed.original_ts) : Number.NaN
    const mediaAt = Number.isFinite(firstSigned) ? firstSigned : signedAt
    // Same clock-free rule: the age is the saved frame's own first signing time, so a reload cannot reset it.
    if (
      parsed.type === 'message' &&
      parsed.intent === 'run' &&
      Number.isFinite(mediaAt) &&
      Date.parse(signedTs()) - mediaAt >= RUN_MAX_AGE_MS
    )
      throw new RunStaleError(e.writtenAt !== null)
    if (!Number.isFinite(signedAt) || (!restart && Date.parse(signedTs()) - signedAt < RESIGN_AFTER_MS)) return e
    const k = await c.ensureKey()
    if (parsed.device_id !== k.deviceId) return e // another identity's frame is never signed as this one
    const { osig: _old, original_ts: firstWritten, ...rest } = parsed
    // The Mac reads `ts` as when this was signed. A Mac that lists the feature also gets when the words were first written
    // (kept through every later re-sign); an older one would refuse the unknown field, so it gets none.
    const original = typeof firstWritten === 'string' ? firstWritten : parsed.ts
    const tellsOriginal = store.getState().presence.features?.includes(ORIGINAL_TS_FEATURE)
    const signed = await signOwnerFrame(
      { ...rest, id: newUlid(), ts: signedTs(), ...(tellsOriginal ? { original_ts: original } : {}) } as never,
      k.privateKey,
    )
    // The dedupe memory counts from the first write, so a normal re-sign keeps it; the owner's tap on a message that may
    // already be delivered starts over (that memory is gone), as a message never written.
    const { tapped: _used, ...kept } = e
    const next: OutboxEntry = {
      ...kept,
      id: (signed as { id: string }).id,
      bytes: JSON.stringify(signed),
      // an older build's entry keeps counting from when it was signed, not from this re-sign
      ...(restart ? { writtenAt: null } : e.writtenAt === undefined ? { writtenAt: signedAt } : {}),
    }
    if (c.epoch !== began) throw new TalosClientError('internal', 'Signed out')
    await storage.put('outbox', next.id, next) // the new row is saved before the old one goes
    if (c.epoch !== began) {
      // A sign-out drops the new row; an expired session keeps the message, so the new row replaces the old one.
      await storage.del('outbox', queueKeptAt.get(began) ? e.id : next.id).catch(() => {})
      throw new TalosClientError('internal', 'Signed out')
    }
    c.outbox = c.outbox.map((x) => (x.id === e.id ? next : x))
    await storage.del('outbox', e.id).catch(() => {})
    return next
  }

  c.holdAsAmbiguous = holdAsAmbiguous
  c.keepTap = keepTap
  c.mayAlreadyBeDelivered = mayAlreadyBeDelivered
  c.sendEntry = sendEntry
  c.sendFailed = sendFailed
}
