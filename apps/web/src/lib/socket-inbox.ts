// What the owner did that the relay must hear even when the socket was down at the time. The inbox change queue:
// Done/Snooze changes kept until the relay acks them, sent again on each `ready`, and taken back off the row when the
// relay refuses one. And the read marks: a thread read while the socket could not carry it, sent at the next `ready`.

import { type Frame, type FrameOf, type InboxItemT, newUlid, ownValue } from '@talos-app/protocol'
import { flushDone } from './endNeedsYou.ts'
import { INBOX_QUEUE, INBOX_SAVE_RETRY_MS } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import { createInboxRefresh } from './socket-inbox-refresh.ts'
import type { InboxOutcome, InboxPatch } from './socket-types.ts'

export function createSocketInbox(c: SocketCtx) {
  const { inboxInFlight, now, set, storage, store } = c

  function applyInboxPatch(eventId: string, patch: InboxPatch) {
    set((st) => ({
      inbox: st.inbox.map(
        (i): InboxItemT =>
          // A change that waits on a state (a read on open) goes onto a row only while it is still in that state.
          i.id === eventId && !(patch.ifState && i.state !== patch.ifState)
            ? {
                ...i,
                ...(patch.state ? { state: patch.state } : {}),
                ...(patch.snoozeUntil ? { snooze_until: patch.snoozeUntil } : {}),
              }
            : i,
      ),
    }))
  }
  /**
   * A frame from the relay just set this item's state. While a change made here is still unanswered, the relay will hold
   * that change after whatever the frame says (a catch-up replays older changes, this device's own among them), so it goes
   * back on the row. What the frame said is what a refusal goes back to.
   */
  function keepQueuedInbox(
    eventId: string,
    theirs: { state?: InboxItemT['state']; snooze_until?: string },
    seq: number | undefined,
  ) {
    const patch = c.inboxQueue.get(eventId)
    if (!patch) return
    if (theirs.state)
      c.inboxBefore.set(eventId, {
        state: theirs.state,
        ...(theirs.snooze_until ? { snooze_until: theirs.snooze_until } : {}),
        ...(seq !== undefined ? { seq } : {}),
      })
    applyInboxPatch(eventId, patch)
    if (theirs.state) recordState(eventId, patch.state)
  }
  /** Sets the Done view's record of an item's state. An item no relay frame has spoken of has none, and gets none here. */
  function recordState(eventId: string, state: InboxItemT['state'] | undefined) {
    if (state && ownValue(store.getState().inboxStates, eventId) !== undefined)
      set((s) => ({ inboxStates: { ...s.inboxStates, [eventId]: state } }))
  }
  const refreshUnlisted = createInboxRefresh(c)
  /**
   * Saves the queue so a change made offline survives a closed tab. A save the storage refuses is not forgotten: the queue
   * stays in memory (it is what is sent), and the save is tried again on the next change and on a timer until it lands.
   */
  function saveInboxQueue(): Promise<void> {
    if (c.inboxSaveTimer) {
      clearTimeout(c.inboxSaveTimer)
      c.inboxSaveTimer = null
    }
    // Another tab of the same profile shares this storage: its saved changes stay, unless this tab settled them.
    return (async () => {
      let other: Array<[string, InboxPatch]> = []
      try {
        const q = await storage.get<Array<[string, InboxPatch]>>('cache', INBOX_QUEUE)
        if (Array.isArray(q)) other = q.filter(([id]) => !c.inboxQueue.has(id) && !c.inboxSettledIds.has(id))
      } catch {}
      const writing = [...other, ...c.inboxQueue] // what the queue holds now, not what it held at an earlier failure
      await storage.put('cache', INBOX_QUEUE, writing)
    })().catch(() => {
      if (c.closed || c.inboxSaveTimer) return
      c.inboxSaveTimer = setTimeout(() => {
        c.inboxSaveTimer = null
        if (!c.closed) void saveInboxQueue()
      }, INBOX_SAVE_RETRY_MS)
    })
  }
  /**
   * Sends every queued inbox change that is not on the wire; an entry leaves the queue when the relay acks it or answers
   * with any error but `internal`. A change sent on a socket that was let go of counts as on the wire until that socket
   * has closed (or its grace is over): the answer may still be on its way there, and a second send would race it.
   */
  function flushInbox() {
    if (!c.canSend() || !c.ws) return
    const sock = c.ws
    for (const [eventId, patch] of c.inboxQueue) {
      if ([...inboxInFlight.values()].some((f) => f.patch === patch)) continue // already on the wire
      const id = newUlid()
      inboxInFlight.set(id, { eventId, patch, sock })
      sock.send(
        JSON.stringify({
          v: 1,
          type: 'inbox.update',
          id,
          ts: new Date(now()).toISOString(),
          event_id: eventId,
          ...(patch.state ? { state: patch.state } : {}),
          ...(patch.ifState ? { if_state: patch.ifState } : {}),
          ...(patch.snoozeUntil ? { snooze_until: patch.snoozeUntil } : {}),
        }),
      )
    }
  }
  /**
   * Puts a row (and the Done view's record) back to what the relay holds, under a change made here that does not stand:
   * refused, or taken and then replaced by a newer change from another device. Only while the row still shows that
   * change: one that another device (or the Mac) has moved on since is left alone. After a reload the earlier state is
   * not known until a frame says it, and the row then waits for the next inbox load to correct it.
   */
  function takeBack(eventId: string, patch: InboxPatch) {
    const before = c.inboxBefore.get(eventId)
    if (!before) return
    recordState(eventId, before.state)
    set((st) => ({
      inbox: st.inbox.map((i): InboxItemT => {
        if (i.id !== eventId) return i
        if (patch.state && i.state !== patch.state) return i
        if (patch.snoozeUntil && i.snooze_until !== patch.snoozeUntil) return i
        const { snooze_until: _was, ...rest } = i
        return { ...rest, state: before.state, ...(before.snooze_until ? { snooze_until: before.snooze_until } : {}) }
      }),
    }))
  }
  /**
   * The relay answered a queued change. `retry`: it could not save it (worth another try), so the change stays queued
   * and goes out at the next flush. `refused`: it will never apply, so it leaves the queue and the row goes back.
   */
  function inboxSettled(frameId: string, outcome: InboxOutcome = 'acked', seq?: number): boolean {
    const f = inboxInFlight.get(frameId)
    if (!f) return false
    inboxInFlight.delete(frameId)
    settle(f, outcome, seq)
    // A socket kept open for its answers closes once the last one is in.
    if (f.sock !== c.ws && !onWire(f.sock)) {
      const timer = graceTimers.get(f.sock)
      if (timer) clearTimeout(timer)
      graceTimers.delete(f.sock)
      closeKept(f.sock)
    }
    return true
  }
  function settle(
    f: { eventId: string; patch: InboxPatch; sock: WebSocket | null },
    outcome: InboxOutcome,
    seq: number | undefined,
  ) {
    if (outcome === 'retry') {
      // Came on a socket let go of: the current one skipped it while it was on the wire there, so it goes out now. On the
      // current socket it waits for the next connection, not a resend loop.
      if (f.sock !== c.ws) flushInbox()
      return
    }
    // An ack that arrives late on a socket let go of: the current one may already have brought a change the relay stored
    // after it. (On the current socket frames come in the relay's order, so an ack there is always the newest word.)
    const held = c.inboxBefore.get(f.eventId)?.seq
    const replaced = f.sock !== c.ws && outcome === 'acked' && held !== undefined && seq !== undefined && held > seq
    // Only the change that was sent leaves the queue: a newer one for the same item stays.
    const newest = c.inboxQueue.get(f.eventId) === f.patch
    if (newest) {
      c.inboxQueue.delete(f.eventId)
      c.inboxSettledIds.add(f.eventId)
      void saveInboxQueue()
      if (outcome === 'refused' || replaced) takeBack(f.eventId, f.patch)
      else recordState(f.eventId, f.patch.state)
      c.inboxBefore.delete(f.eventId)
    } else if (outcome === 'acked' && !replaced) {
      // A newer change waits on top of this one. The relay now holds this one, so that is what a refusal goes back to.
      const before = c.inboxBefore.get(f.eventId)
      if (before)
        c.inboxBefore.set(f.eventId, {
          state: f.patch.state ?? before.state,
          ...(f.patch.snoozeUntil
            ? { snooze_until: f.patch.snoozeUntil }
            : before.snooze_until
              ? { snooze_until: before.snooze_until }
              : {}),
          ...(seq !== undefined ? { seq } : {}),
        })
    }
  }

  /**
   * Changes sent on `sock` will not be answered now (it closed, or its grace is over): they go out again on the current
   * socket, once. A socket kept open for them is closed.
   */
  function releaseSocket(sock: WebSocket | null) {
    const timer = graceTimers.get(sock)
    if (timer) clearTimeout(timer)
    graceTimers.delete(sock)
    let released = false
    for (const [id, f] of inboxInFlight)
      if (f.sock === sock) {
        inboxInFlight.delete(id)
        released = true
      }
    closeKept(sock)
    if (released) flushInbox()
  }
  const onWire = (sock: WebSocket | null) => [...inboxInFlight.values()].some((f) => f.sock === sock)
  /** Sockets let go of but left open: inbox changes sent on them still wait for their answer there. */
  const keptOpen = new Set<WebSocket>()
  function closeKept(sock: WebSocket | null) {
    if (!sock || !keptOpen.delete(sock)) return
    try {
      sock.close()
    } catch {}
  }
  /**
   * `sock` stops being the current socket. While inbox changes sent on it are unanswered it is left open: a WebSocket
   * fires no message once close() is called, so closing it now would drop their answers, and each change would go out a
   * second time. It closes when the last one is answered, or when the grace ends (then they go out again, once). If the
   * relay or the network closes it first, its close event sends them again, once. False: nothing waits on it, close it.
   */
  function inboxLetGo(sock: WebSocket | null): boolean {
    if (!sock || !onWire(sock)) return false
    keptOpen.add(sock)
    inboxSocketGone(sock)
    return true
  }
  /** A frame on a socket let go of: only an answer to an inbox change sent there counts; the rest is the old link's. */
  function inboxAnswerOnOld(sock: WebSocket, frame: Frame) {
    if (frame.type !== 'ack' && frame.type !== 'error') return
    const ref = frame.ref
    if (typeof ref !== 'string' || inboxInFlight.get(ref)?.sock !== sock) return
    if (frame.type === 'ack') inboxSettled(ref, 'acked', frame.seq)
    else inboxSettled(ref, frame.code === 'internal' ? 'retry' : 'refused')
  }
  /**
   * `sock` is no longer the current socket. What was sent on it stays on the wire until it closes: frames the relay sent
   * before its close still arrive, an answer among them. A socket that never reports its close is given up after a
   * grace.
   */
  function inboxSocketGone(sock: WebSocket | null) {
    if (graceTimers.has(sock) || ![...inboxInFlight.values()].some((f) => f.sock === sock)) return
    graceTimers.set(
      sock,
      setTimeout(() => releaseSocket(sock), c.inboxAnswerGraceMs),
    )
  }
  const graceTimers = new Map<WebSocket | null, ReturnType<typeof setTimeout>>()
  function inboxForget() {
    for (const t of graceTimers.values()) clearTimeout(t)
    graceTimers.clear()
    inboxInFlight.clear()
    for (const s of [...keptOpen]) closeKept(s)
  }

  // ---- read marks ----------------------------------------------------------------------------------------------
  /**
   * Sends every waiting read mark. The relay does not answer one, and refuses an unpinned device's frames, so a mark
   * waits here until the Mac has pinned this device: sent before that it would be lost with nothing to say so.
   */
  function flushReads() {
    if (!c.canSend() || !store.getState().devicePinned) return
    for (const [threadId, q] of c.readQueue) {
      c.send({ type: 'thread.read', thread_id: threadId, up_to_seq: q.upTo })
      // Kept until the relay is known to have it. Without its mark (an older relay), or with one already there, a later
      // `ready` could not tell a lost mark from one that arrived.
      if (q.known !== undefined && q.upTo > q.known)
        c.readSent.push({ threadId, upTo: q.upTo, cleared: q.cleared, known: q.known, at: now() })
    }
    c.readQueue.clear()
    flushDone(c)
  }
  function readsHeard(sentAt: number) {
    if (c.readSent.length > 0) c.readSent = c.readSent.filter((r) => r.at >= sentAt)
  }
  function forgetSentReads(threadId: string) {
    c.readSent = c.readSent.filter((r) => r.threadId !== threadId)
  }
  /**
   * Marks written to the last socket that may have died with it. The `ready` says how far the relay got: the marks past that
   * go back in front of the ones still waiting, if the first of them was made on the very mark the relay holds. Anything
   * else means another device spoke, and they are dropped (`readsOnReady` has the reasons).
   */
  function requeueLostReads(marks: Record<string, number>) {
    const lost = new Map<string, typeof c.readSent>()
    for (const r of c.readSent) {
      if (r.upTo <= (ownValue(marks, r.threadId) ?? 0)) continue
      lost.set(r.threadId, [...(lost.get(r.threadId) ?? []), r])
    }
    c.readSent = []
    for (const [threadId, rows] of lost) {
      const known = ownValue(marks, threadId) ?? 0
      if (rows[0]?.known !== known) continue
      const q = c.readQueue.get(threadId)
      c.readQueue.set(threadId, {
        upTo: Math.max(q?.upTo ?? 0, ...rows.map((r) => r.upTo)),
        cleared: rows.reduce((n, r) => n + r.cleared, q?.cleared ?? 0),
        known,
      })
    }
  }
  /**
   * The owner read `threadId` up to `upTo`, which cleared `cleared` unread here. `known` is the relay's mark for the
   * thread as this device last knew it, before this read (absent with an older relay, or before the first `ready` over
   * a cache saved without marks). Goes out now, or at the next `ready`.
   */
  function queueRead(threadId: string, upTo: number, cleared: number, known: number | undefined) {
    const q = c.readQueue.get(threadId)
    c.readQueue.set(threadId, {
      upTo: Math.max(q?.upTo ?? 0, upTo),
      cleared: (q?.cleared ?? 0) + Math.max(0, cleared),
      // the first read's: later ones saw this device's own, raised, mark
      ...(q ? (q.known !== undefined ? { known: q.known } : {}) : known !== undefined ? { known } : {}),
    })
    flushReads()
  }
  /**
   * The `ready` just applied gave the relay's counts and marks, from before it heard the marks still waiting here.
   *
   * A waiting mark is sent only when the relay's mark for the thread is exactly where this device last knew it: then
   * nobody else has spoken, the relay's count still holds the rows the owner read here, so those come off (what is
   * left arrived meanwhile) and the mark goes out. When the relay's mark has moved at all, another device spoke after
   * this one knew it, and the waiting mark is dropped with the relay's count and mark left as `ready` gave them:
   *  - at or past this mark: it read as far or further, nothing to add;
   *  - anywhere else (below what was known, or between that and this mark): a mark-unread puts the relay's mark just
   *    under the thread's newest row, which can be either side of what this device knew. Sending the read then would
   *    raise the mark and clear the unread the owner asked for on the other device. A partial read from another device
   *    looks the same and is treated the same; the cost is that the rows read here show as unread until the thread is
   *    opened again, and the relay's count, which other devices share, is never made wrong.
   * An older relay sends no marks: the mark is sent, as it always was when online.
   */
  function readsOnReady(frame: FrameOf<'ready'>) {
    // An unpinned device gets the handshake part of `ready` only (no counts, no marks): nothing to square yet.
    if (!store.getState().devicePinned) return
    if (frame.read_upto) requeueLostReads(frame.read_upto)
    for (const [threadId, q] of [...c.readQueue]) {
      const held = frame.read_upto ? (ownValue(frame.read_upto, threadId) ?? 0) : undefined
      if (held !== undefined && held !== (q.known ?? 0)) {
        c.readQueue.delete(threadId)
        continue
      }
      const theirs = frame.unread ? (ownValue(frame.unread, threadId) ?? 0) : undefined
      set((s) => ({
        ...(theirs !== undefined ? { unread: { ...s.unread, [threadId]: Math.max(0, theirs - q.cleared) } } : {}),
        ...(s.readUpto
          ? { readUpto: { ...s.readUpto, [threadId]: Math.max(ownValue(s.readUpto, threadId) ?? 0, q.upTo) } }
          : {}),
      }))
    }
    flushReads()
  }

  c.applyInboxPatch = applyInboxPatch
  c.keepQueuedInbox = keepQueuedInbox
  c.refreshUnlisted = refreshUnlisted
  c.flushInbox = flushInbox
  c.inboxSettled = inboxSettled
  c.inboxSocketGone = inboxSocketGone
  c.inboxSocketClosed = releaseSocket
  c.inboxLetGo = inboxLetGo
  c.inboxAnswerOnOld = inboxAnswerOnOld
  c.inboxForget = inboxForget
  c.saveInboxQueue = saveInboxQueue
  c.queueRead = queueRead
  c.flushReads = flushReads
  c.readsHeard = readsHeard
  c.forgetSentReads = forgetSentReads
  c.readsOnReady = readsOnReady
}
