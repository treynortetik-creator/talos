// Signed history reads and media re-uploads, routed to the Mac and the answer routed back to the asking socket; also the
// catch-up an app gets after `hello` and the stored-frame-to-message conversion both use.
// Handlers of the Hub class (hub.ts), which forwards to them. Dispatch and the first trust checks (session, pairing,
// schema) are in hub-app-conn.ts and hub-app-frames.ts; some handlers here run their own device, seen-id, step-up
// or card-state checks, so read both when auditing trust.
import {
  type CardT,
  cardHistoryRow,
  type FrameOf,
  isNativeReplyMessageId,
  legacyMessage,
  MAX_FRAME_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageT,
  ownerMessageFromFrame,
  ownValue,
} from '@talos-app/protocol'
import type { RateLimiter } from '../auth/limits.ts'
import { buildCatchupSnapshot, decideCatchup, replaySize } from './catchup-snapshot.ts'
import type { AppConn, HubDeps, Ref } from './hub.ts'
import { CATCHUP_PAGE } from './hub-types.ts'
import type { StoredFrame } from './store.ts'
import { mkFrame } from './util.ts'

/**
 * The most events one history request reads looking for rows to show. Past it the request goes to the Mac (online) or
 * answers what it found (away): a long run of events that make no row (permission cards) must not hold the relay up.
 */
export const HISTORY_SCAN_CAP = 2000

/** Room kept in a catch-up batch for its own fields (type, id, ts, from/to seq, more). */
const CATCHUP_BATCH_OVERHEAD = 2048

/** What the history handlers use of Hub, and nothing else. Hub builds it in its constructor. */
export type HistoryCtx = {
  d: HubDeps
  historyReqs: Map<string, Ref & { frameId: string }>
  historyFrameIds: Map<string, number>
  readLimits: RateLimiter
  ownerDeviceOk(a: AppConn, deviceId: string, frameId: string): boolean
  appError(a: AppConn, code: string, message: string, ref?: unknown): void
  sendApp(a: AppConn, frame: Record<string, unknown>): void
  sendBridge(frame: Record<string, unknown>): void
  rememberRef(frameId: string, a: AppConn, threadId: string | null, volatile?: boolean): void
  bridgeOnline(): boolean
  pruneHistoryReqs(): void
  eventMessage(f: StoredFrame): MessageT | null
  readBudget(a: AppConn, name: 'history' | 'media_fetch', ref: string): boolean
}

export const historyFrames = {
  /** Takes one token from this socket's `name` bucket; at the limit the app is told and the frame goes no further. */
  readBudget(this: HistoryCtx, a: AppConn, name: 'history' | 'media_fetch', ref: string): boolean {
    const r = this.readLimits.take(name, a.id)
    if (r.ok) return true
    this.appError(a, 'rate_limited', `too many requests, try again in ${r.retryAfterS}s`, ref)
    return false
  },

  history(this: HistoryCtx, a: AppConn, frame: FrameOf<'history.request'>, raw: Record<string, unknown>): void {
    const store = this.d.store
    // A signed request must come from this session's own device (the Mac checks the signature itself; this stops a
    // session from relaying another device's frame). An unsigned one (an old app) is forwarded: the Mac answers it with
    // an "update the app" error and no data.
    if (frame.device_id !== undefined && !this.ownerDeviceOk(a, frame.device_id, frame.id)) return
    // Every signed read has a per-socket budget; history had only the 30 frames/s one, so a stolen session cookie could
    // keep the Mac's read queue busy with forged requests.
    if (!this.readBudget(a, 'history', frame.id)) return
    // A request id is good once, whichever side answers. The Mac refuses a reused id for the pages it serves; the pages
    // the relay serves from its own buffer (scroll-back by seq) had no such check, so captured bytes sent again on a new
    // socket were answered. Same code and words as the Mac's refusal, to the asker only, nothing stored.
    // Kept in the store, not in memory: it survives a restart and the 5000-id cap, and the sweeper ages it out.
    if (store.seen(`hq:${frame.id}`) !== undefined) {
      this.appError(a, 'sig_invalid', 'That request was already used.', frame.id)
      return
    }
    store.rememberSeen(`hq:${frame.id}`)
    this.historyFrameIds.set(frame.id, this.d.clock.now())
    // The search context view: paging by message id is the Mac's, always forwarded.
    if (frame.before_id !== undefined || frame.after_id !== undefined || frame.around_id !== undefined) {
      if (!this.bridgeOnline()) {
        this.sendApp(
          a,
          mkFrame(this.d.clock, 'history.page', {
            request_id: frame.request_id,
            thread_id: frame.thread_id,
            messages: [],
            has_more: false,
            unavailable: 'mac_offline',
          }),
        )
        return
      }
      this.pruneHistoryReqs()
      this.historyFrameIds.set(frame.id, this.d.clock.now())
      this.historyReqs.set(frame.request_id, {
        socketId: a.id,
        threadId: frame.thread_id,
        at: this.d.clock.now(),
        frameId: frame.id,
        ...(frame.after_id !== undefined ? { forward: true } : {}),
      })
      this.sendBridge(raw)
      return
    }
    let before: number | null = frame.before_seq ?? null
    if (before === null && frame.before_ts) {
      const r = store.db
        .prepare('select min(seq) m from core_events where created_at >= ?')
        .get(Date.parse(frame.before_ts)) as { m: number | null }
      before = r.m
    }
    // Only rows the app can show count toward the page: an event that makes no row (a permission card, a pending card,
    // an owner copy) is read past, so a page is never empty while more remain and a short thread still goes to the Mac.
    const shown: MessageT[] = [] // newest first
    let read = 0
    let capped = false
    for (let cursor = before; shown.length <= frame.limit; ) {
      const events = store.threadEvents(frame.thread_id, cursor, frame.limit + 1)
      read += events.length
      for (const f of events) {
        const m = this.eventMessage(f)
        if (m) shown.push(m)
      }
      if (events.length <= frame.limit) break
      if (read >= HISTORY_SCAN_CAP) {
        capped = true
        break
      }
      cursor = (events[events.length - 1] as StoredFrame).relay.seq
    }
    const rows = shown.slice(0, frame.limit).reverse()
    const messages = a.messageFiles ? rows : rows.map(legacyMessage)
    const respond = (extra: Record<string, unknown>) =>
      this.sendApp(
        a,
        mkFrame(this.d.clock, 'history.page', {
          request_id: frame.request_id,
          thread_id: frame.thread_id,
          messages,
          has_more: false,
          ...extra,
        }),
      )
    if (shown.length > frame.limit) {
      respond({ has_more: true })
      return
    }
    // The buffer cannot fill the page. A buffer the sweep never touched used to be taken as the whole history, but a relay may
    // be younger than the conversation (a new, restored or replaced volume): a signed request is asked of the Mac while it is
    // online, and it answers an empty page when it has nothing older (bug hunt R11). An unsigned one (an old app) is still
    // answered from the buffer: the Mac would only tell it to update, with no rows.
    // Offline, a signed one is told the Mac is away (it may hold more), never that the conversation starts here.
    // Stopped at the read cap with the page not full: the Mac may hold the rest, so it is asked when it is online; away,
    // the rows found go with has_more (their seqs move the app's cursor). With no row found, an empty page with has_more
    // would be asked again unchanged (the app's cursor is the lowest seq it holds), so the Mac is said to be away: the
    // button stays for its return and the scan stays bounded.
    if (capped && !this.bridgeOnline()) {
      if (messages.length === 0) {
        this.d.log.warn({ thread: frame.thread_id, read }, 'history page: no row within the read cap, Mac away')
        respond({ unavailable: 'mac_offline' })
        return
      }
      respond({ has_more: true })
      return
    }
    if (!capped && store.floor() === null && frame.device_id === undefined) {
      respond({})
      return
    }
    if (!this.bridgeOnline()) {
      respond({ unavailable: 'mac_offline' })
      return
    }
    this.pruneHistoryReqs()
    this.historyFrameIds.set(frame.id, this.d.clock.now())
    this.historyReqs.set(frame.request_id, {
      socketId: a.id,
      threadId: frame.thread_id,
      at: this.d.clock.now(),
      frameId: frame.id,
      ...(frame.before_ts === undefined ? { scrollBack: true } : {}),
    })
    this.sendBridge(raw)
  },

  /** The `media.fetch` frame: device check, read budget, id check, then forwarded to the Mac. The `case` of that name in Hub.onAppFrameBuiltin. */
  onMediaFetch(this: HistoryCtx, a: AppConn, frame: FrameOf<'media.fetch'>, raw: Record<string, unknown>) {
    const store = this.d.store
    // Signed like a history read: this session's own device only. An unsigned one (an old app) is forwarded; the Mac
    // answers it with an "update the app" error and uploads nothing.
    if (frame.device_id !== undefined && !this.ownerDeviceOk(a, frame.device_id, frame.id)) return
    if (!this.readBudget(a, 'media_fetch', frame.id)) return
    // A frame id the store already holds belongs to a stored frame (a card decision, a message): never reuse it.
    if (store.getEventByFrameId(frame.id))
      return this.appError(a, 'bad_frame', 'that request id is already used', frame.id)
    if (!this.bridgeOnline()) return this.appError(a, 'mac_offline', 'your Mac is offline', frame.id)
    this.rememberRef(frame.id, a, null, true) // the Mac's refusal goes back to this socket, never into a thread
    return this.sendBridge(raw)
  },
  /**
   * `catchup.request` and the catch-up after `hello`: what the app missed since `since`, as a reset, a summary and one batch,
   * or, past the replay bounds and for an app that takes it, one snapshot of now (catchup-snapshot.ts; paged when it cannot fit).
   */
  sendCatchup(this: HistoryCtx, a: AppConn, since: number): void {
    const store = this.d.store
    // The floor an app can see: a device that holds every app frame is never told to wipe because bridge-only frames after
    // them were swept (bug hunt R9).
    const floor = store.appFloor()
    if (floor !== null && since + 1 < floor) {
      this.sendApp(a, mkFrame(this.d.clock, 'catchup.reset', { min_seq: floor }))
      since = floor - 1
    } else if (since > store.maxSeq()) {
      // The app is ahead of us (volume lost or restored): resync it from what we have.
      const min = floor ?? 1
      this.sendApp(a, mkFrame(this.d.clock, 'catchup.reset', { min_seq: min }))
      since = min - 1
    }
    const size = store.steps.time('sizing missed messages', () => replaySize(store, since))
    const summary = () =>
      store.steps.time('summarizing chats', () => historyFrames.sendCatchupSummary.call(this, a, since))
    if (a.catchupSnapshot && decideCatchup(size) === 'snapshot') {
      const now = buildCatchupSnapshot(store, since, (f) => this.eventMessage(f))
      if (now) {
        if (!a.messageFiles) now.messages = now.messages.map(legacyMessage)
        summary()
        this.sendApp(a, mkFrame(this.d.clock, 'catchup.snapshot', now))
        return
      }
    }
    if (size.replayEvents > CATCHUP_PAGE) summary()
    // Cut by bytes as well as rows, so one batch never passes the frame cap (200 large messages could make ~50 MB; bug hunt
    // R18). The first frame always goes: it fitted a frame when it was stored.
    const frames: StoredFrame[] = []
    let room = MAX_FRAME_BYTES - CATCHUP_BATCH_OVERHEAD
    const page = store.steps.time('reading a page of messages', () => store.appEventsAfter(since, CATCHUP_PAGE))
    for (const f of page) {
      const size = Buffer.byteLength(JSON.stringify(f)) + 1
      if (frames.length > 0 && size > room) break
      // Older pages get the same display row as a live send. Never shorten a signed message.
      if (
        !a.messageFiles &&
        f.type === 'message' &&
        Array.isArray(f.attachments) &&
        f.attachments.length > MAX_MESSAGE_ATTACHMENTS
      ) {
        const row = this.eventMessage(f)
        if (row)
          frames.push({
            type: 'message.stored',
            v: 1,
            id: f.id,
            ts: f.ts,
            relay: f.relay,
            client_msg_id: row.id,
            message: legacyMessage(row),
          })
      } else frames.push(f)
      room -= size
    }
    if (frames.length === 0) return
    const last = (frames[frames.length - 1] as StoredFrame).relay.seq
    this.sendApp(
      a,
      mkFrame(this.d.clock, 'catchup.batch', {
        from_seq: since + 1,
        to_seq: last,
        frames,
        more: size.replayEvents > frames.length,
      }),
    )
  },

  sendCatchupSummary(this: HistoryCtx, a: AppConn, since: number): void {
    const store = this.d.store
    const unread = store.unreadByThread()
    const lastAt = store.lastEventAtByThread()
    const open = store.openCards(this.d.clock.now())
    const needs = new Set(open.map((c) => c.thread_id))
    const ids = new Set([...Object.keys(unread), ...Object.keys(lastAt)])
    this.sendApp(
      a,
      mkFrame(this.d.clock, 'catchup.summary', {
        since_seq: since,
        threads: [...ids].map((t) => ({
          thread_id: t,
          unread: ownValue(unread, t) ?? 0,
          last_ts: ownValue(lastAt, t) ? new Date(ownValue(lastAt, t) as number).toISOString() : null,
          needs_you: needs.has(t),
        })),
        open_cards: open.length,
      }),
    )
  },

  /** One stored frame as the message the app would show, or null for a frame that is not a message. */
  eventMessage(this: HistoryCtx, f: StoredFrame): MessageT | null {
    const seq = f.relay.seq
    let m: MessageT | null = null
    if (f.type === 'message') {
      // The same builder as the live `message.stored` and the app's replay; a history row shows a receipt only from the meta below.
      const { receipt: _sent, ...row } = ownerMessageFromFrame(f as unknown as FrameOf<'message'>, {
        seq,
        created_at: f.relay.received_at,
      })
      m = row
    } else if ((f.type as string) === 'voice_note') {
      // A row stored before voice notes were archived (docs/archived/voice.md): history still shows it. Nothing writes one now.
      const x = f as unknown as {
        client_msg_id: MessageT['id']
        thread_id: string
        attachment: NonNullable<MessageT['attachments']>[number]
      }
      m = {
        id: x.client_msg_id,
        thread_id: x.thread_id,
        author: 'owner',
        kind: 'voice_note',
        format: 'plain',
        attachments: [x.attachment],
        via: 'app',
        created_at: f.relay.received_at,
      }
    } else if (f.type === 'card.create') {
      // The row the Mac's own pages carry for a card (cards-ledger.ts writeCardRow). A card still pending is shown by
      // `ready` at the bottom, and a permission card never has a row.
      const c = (f as unknown as { card: CardT }).card
      if (c.kind === 'permission' || this.d.store.getCard(c.id)?.state === 'pending') return null
      m = cardHistoryRow(c)
    } else if (f.type === 'reply' || f.type === 'message.stored') {
      const msg = (f as unknown as { message: MessageT }).message
      // Owner rows come from a `message` frame, except a share and a reply typed in a notification (RELAY-5): neither has
      // such a frame, so they are kept (hub-cards.ts stores the native reply as message.stored)
      if (
        f.type === 'message.stored' &&
        msg.author === 'owner' &&
        msg.via !== 'share' &&
        !isNativeReplyMessageId(msg.id)
      )
        return null
      m = { ...msg }
    }
    if (!m) return null
    const meta = this.d.store.getMeta(m.id)
    return {
      ...m,
      seq,
      ...(meta.receipt ? { receipt: meta.receipt } : {}),
      ...(meta.transcript ? { transcript: meta.transcript } : {}),
    }
  },
}
