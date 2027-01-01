// The signed outbox, loaded and kept: reading the saved queue at start, giving waiting messages their rows back,
// dropping an acked entry, the per-message lock, and the written mark.

import { type AttachmentRefT, type MessageRefT, type MessageT, newId } from '@talos-app/protocol'
import { isArchivedVoice } from './archivedVoice.ts'
import { type ClientState, TalosClientError } from './client.ts'
import { type PlacedMessage, placeCached, placeSeqOf } from './historyPlace.ts'
import { releaseAck } from './reloadHold.ts'
import type { SavedQueues } from './socket-client-session.ts'
import { ACKED_REFS_MAX, SNAPSHOT } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import { pickSnapshot } from './socket-state.ts'
import type { OutboxEntry } from './socket-types.ts'
import { signedFor } from './unsent.ts'

/** The line shown when a voice note that was waiting to be sent is removed on start (voice input is archived). */
export const VOICE_NOTE_REMOVED_NOTE = 'An unsent voice note was removed (voice notes are off)'

export function createOutboxQueue(c: SocketCtx) {
  const { entryLocks, now, queueKeptAt, storage, store, writtenOn } = c

  // ---- outbox --------------------------------------------------------------------------------------------------
  /**
   * Restores the saved queue. With a known device, only what that device signed is kept: a different sign-in proves a
   * different identity, and its waiting messages are removed rather than sent as this one (the owner is told).
   */
  async function loadOutbox({ outbox, recordings, inbox }: SavedQueues) {
    const { epoch } = c
    const deviceId = c.key?.deviceId
    const stale = () => c.epoch !== epoch || c.key?.deviceId !== deviceId
    const stored = await outbox
    if (stale()) return
    // Voice input is archived (docs/archived/voice.md): a voice note or live-call question that an older build left in the
    // queue, or a recording it left waiting to upload, is never sent. They are removed, with one line saying so.
    const removed = await dropArchivedVoice(stored, recordings, stale)
    if (stale()) return
    let foreign = 0
    const foreignIds = new Set<string>()
    const mine: OutboxEntry[] = []
    for (const e of stored as OutboxEntry[]) {
      if (isArchivedVoice(e)) continue
      const who = signedFor(e.bytes)
      if (deviceId !== undefined && who !== null && who !== deviceId) {
        foreign++
        foreignIds.add((e as OutboxEntry).clientMsgId)
        await storage.del('outbox', e.id)
        if (stale()) return
        continue
      }
      mine.push(e)
    }
    c.outbox = mine.sort((a, b) => a.order - b.order)
    try {
      const q = await inbox
      if (!stale()) c.inboxQueue = new Map(Array.isArray(q) ? q : [])
    } catch {}
    if (stale()) return
    c.outboxOrder = 0
    restoreRows(c.outbox)
    const waiting = new Set(mine.map((e) => e.clientMsgId))
    c.set((st) => ({
      messages: Object.fromEntries(Object.entries(st.messages).map(([t, list]) => [t, placeCached(list, waiting)])),
    }))
    if (foreign > 0) await removeUnsentRows(foreignIds, noticeRemoved(foreign))
    if (removed > 0 && !stale()) c.addSystemRow(VOICE_NOTE_REMOVED_NOTE, newId('m'))
  }

  /** Another tab may have queued a message and closed while we were offline. Leave its signed bytes and ids intact:
   * the relay deduplicates by client message id when several tabs reconnect together. */
  async function mergeSharedOutbox() {
    const { epoch, key } = c
    if (!key) return
    // Remember both sides of the read so a concurrent discard, ack, re-sign or new send stays authoritative.
    const known = new Set(c.outbox.map((e) => e.clientMsgId))
    const stored = await storage.all<OutboxEntry>('outbox')
    if (c.epoch !== epoch || c.key !== key) return
    for (const e of c.outbox) known.add(e.clientMsgId)
    const added: OutboxEntry[] = []
    for (const e of stored) {
      if (e.kind !== 'message' || known.has(e.clientMsgId) || signedFor(e.bytes) !== key.deviceId) continue
      known.add(e.clientMsgId)
      added.push(e)
    }
    if (!added.length) return
    for (const e of added) {
      const send = c.newSends.get(e.clientMsgId)
      if (send) send.queued = true // this tab's own row, read back before its save answered
    }
    // Order counters are per tab. Break ties by the frame's creation id.
    c.outbox = c.outbox.concat(added).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    restoreRows(added)
  }

  /**
   * Deletes the archived voice entries from the saved queue (and the recordings kept for upload), and takes the rows shown
   * for the notes out of the timeline. Returns how many voice notes (not live-call questions) there were.
   */
  async function dropArchivedVoice(
    stored: Array<{ id: string; kind: string }>,
    recordings: SavedQueues['recordings'],
    stale: () => boolean,
  ): Promise<number> {
    const ids = new Set<string>()
    for (const e of stored) {
      if (!isArchivedVoice(e)) continue
      await storage.del('outbox', e.id)
      if (stale()) return 0
      const id = (e as Partial<OutboxEntry>).clientMsgId
      if (e.kind === 'voice_note' && id) ids.add(id)
    }
    for (const v of await recordings) {
      if (stale()) return 0
      await storage.del('blobs', v.clientMsgId)
      ids.add(v.clientMsgId)
    }
    if (ids.size > 0 && !stale())
      c.set((st) => ({
        messages: Object.fromEntries(
          Object.entries(st.messages).map(([t, list]) => [t, list.filter((m) => !ids.has(m.id))]),
        ),
      }))
    return ids.size
  }
  /**
   * Takes the rows of removed entries out of the timeline and out of the saved render cache: left there, they would be
   * drawn as sent. A later start() loads that cache over the timeline, so the notice is saved in it too. A row with a
   * seq or a receipt stays: the relay has that message, or the row already says it was not delivered.
   */
  async function removeUnsentRows(ids: Set<string>, noticeId?: string) {
    const without = (messages: Record<string, MessageT[]>): Record<string, MessageT[]> =>
      Object.fromEntries(
        Object.entries(messages).map(([t, list]) => [
          t,
          list.filter((m) => !ids.has(m.id) || m.seq !== undefined || m.receipt !== undefined),
        ]),
      )
    c.set((st) => ({ messages: without(st.messages) }))
    const note = Object.values(store.getState().messages)
      .flat()
      .find((m) => m.id === noticeId)
    try {
      const snap = await storage.get<Partial<ClientState>>('cache', SNAPSHOT)
      if (!snap) return
      const messages = without(pickSnapshot(snap).messages ?? {})
      if (note) messages[note.thread_id] = [...c.rowsOf(messages, note.thread_id).filter((m) => m.id !== note.id), note]
      await storage.put('cache', SNAPSHOT, { ...snap, messages })
    } catch {} // the cache is only what is drawn first: failing to rewrite it must not stop a start or a re-enrollment
  }
  /**
   * Tells the owner that waiting messages were removed instead of sent (a different sign-in, or a revoked key).
   * Returns the id of the line's row.
   */
  function noticeRemoved(n: number): string {
    const id = newId('m')
    c.addSystemRow(
      `${n === 1 ? '1 message that was waiting was' : `${n} messages that were waiting were`} removed and not sent: ${
        n === 1 ? 'it was' : 'they were'
      } queued under a sign-in that is no longer this one.`,
      id,
    )
    return `m_${id}`
  }
  /** Give each recovered message a row so the owner can see it and tap to retry one that fails. */
  function restoreRows(entries: OutboxEntry[]) {
    const have = (threadId: string, id: string) =>
      c.rowsOf(store.getState().messages, threadId).some((m) => m.id === id)
    for (const e of entries) {
      c.outboxOrder = Math.max(c.outboxOrder, e.order)
      if (have(e.threadId, e.clientMsgId)) continue
      try {
        const f = JSON.parse(e.bytes) as Record<string, unknown>
        c.upsertMessage({
          id: e.clientMsgId,
          thread_id: e.threadId,
          author: 'owner',
          format: 'plain',
          via: f.handsfree ? 'voice' : 'app',
          created_at: typeof f.ts === 'string' ? f.ts : new Date(now()).toISOString(),
          kind: 'text',
          text: typeof f.text === 'string' ? f.text : '',
          attachments: Array.isArray(f.attachments) ? (f.attachments as AttachmentRefT[]) : [],
          ...(Array.isArray(f.refs) ? { refs: f.refs as MessageRefT[] } : {}),
          ...(f.share_content ? { share_content: f.share_content } : {}),
          ...(typeof f.reply_to === 'string' ? { reply_to: f.reply_to } : {}),
        } as MessageT)
      } catch {}
    }
    for (const e of entries)
      if (e.held) c.markFailed(e.clientMsgId, e.held === 'replace' ? 'replace' : e.held === 'final' ? 'final' : 'retry')
    c.refreshQueued()
  }
  async function dropFromOutbox(frameId: string) {
    const e = c.outbox.find((x) => x.id === frameId)
    if (!e) return
    releaseAck(e.clientMsgId)
    c.outbox = c.outbox.filter((x) => x.id !== frameId)
    // The screen follows memory at once; the stored copy goes after. Under load an IndexedDB delete took over 10 s, and a
    // message waiting on it still showed as queued. (A reload before the delete lands sends the stored copy again, and the
    // relay and the Mac drop a repeat of its client message id.)
    c.refreshQueued()
    await storage.del('outbox', frameId)
  }

  async function onAcked(frameId: string, seq?: number) {
    if (c.inboxSettled(frameId, 'acked', seq)) return
    const e = c.outbox.find((x) => x.id === frameId)
    // Before the storage write below: the Mac's refusal can be the very next frame, and must find the row.
    if (e) {
      c.ackedRefs.set(frameId, { clientMsgId: e.clientMsgId, threadId: e.threadId, bytes: e.bytes })
      // Oldest out first. Past this, or after a reload, the relay's own stored row is what tells the owner.
      for (const k of c.ackedRefs.keys()) {
        if (c.ackedRefs.size <= ACKED_REFS_MAX) break
        c.ackedRefs.delete(k)
      }
    }
    // the row's receipt first, like the queue: neither waits on the storage delete
    if (e) {
      writtenOn.delete(e.clientMsgId)
      releaseAck(e.clientMsgId)
    }
    if (e) c.patchMessage(e.clientMsgId, (m) => (m.receipt ? m : { ...m, receipt: 'sent' }))
    // One the relay already had, sent again after a snapshot jumped over it: it goes where it was said, not to the bottom.
    // Its place only, not its number: the rows between it and the snapshot are not here yet (historyPlace.ts).
    if (e && seq !== undefined && seq <= store.getState().lastSeq)
      c.patchMessage(e.clientMsgId, (m) =>
        placeSeqOf(m) === undefined ? ({ ...m, placeSeq: seq } as PlacedMessage) : m,
      )
    await dropFromOutbox(frameId)
  }

  function withEntryLock<T>(clientMsgId: string, fn: () => Promise<T>): Promise<T> {
    const run = (entryLocks.get(clientMsgId) ?? Promise.resolve()).then(fn)
    const tail = run.then(
      () => {},
      () => {},
    )
    entryLocks.set(clientMsgId, tail)
    void tail.then(() => {
      if (entryLocks.get(clientMsgId) === tail) entryLocks.delete(clientMsgId)
    })
    return run
  }

  /** When an older build's frame was signed: the earliest it could have been written to a socket. NaN if unreadable. */
  function signedAtOf(bytes: string): number {
    try {
      return Date.parse(String((JSON.parse(bytes) as { ts?: unknown }).ts))
    } catch {
      return Number.NaN
    }
  }

  /**
   * Saves that this entry is about to be written to a socket, before it is. Throws if that cannot be saved (it is then not
   * sent). `began` is the epoch of the caller: a close() since then means nothing may be written, and one that lands during
   * the save takes the row back out only if the close was a sign-out.
   */
  async function markWritten(e: OutboxEntry, began: number): Promise<OutboxEntry> {
    if (typeof e.writtenAt === 'number') return e
    if (c.epoch !== began) throw new TalosClientError('internal', 'Signed out')
    // An older build did not record the write: count from the signing time (the earliest it could have happened), not from now.
    const legacy = e.writtenAt === undefined ? signedAtOf(e.bytes) : Number.NaN
    const next: OutboxEntry = { ...e, writtenAt: Number.isFinite(legacy) ? legacy : now() }
    await storage.put('outbox', next.id, next)
    if (c.epoch !== began) {
      // A sign-out takes the row back out; an expired session keeps it, as it was before this mark.
      if (queueKeptAt.get(began)) await storage.put('outbox', e.id, e).catch(() => {})
      else await storage.del('outbox', next.id).catch(() => {})
      throw new TalosClientError('internal', 'Signed out')
    }
    c.outbox = c.outbox.map((x) => (x.id === e.id ? next : x))
    return next
  }

  c.dropFromOutbox = dropFromOutbox
  c.loadOutbox = loadOutbox
  c.mergeSharedOutbox = mergeSharedOutbox
  c.markWritten = markWritten
  c.noticeRemoved = noticeRemoved
  c.removeUnsentRows = removeUnsentRows
  c.onAcked = onAcked
  c.signedAtOf = signedAtOf
  c.withEntryLock = withEntryLock
}
