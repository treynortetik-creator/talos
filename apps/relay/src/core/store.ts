// Persistence for the relay core: the replay buffer (events), the bridge outbox, seen ids, cards, thread and status
// rows, message meta (receipts, transcripts), read cursors, media rows, push subscriptions and small state.
// Everything that can carry content is encrypted with the CryptoService (AAD = table:id).
import { createHash, randomBytes } from 'node:crypto'
import {
  type AgentConfigT,
  type ApnsEnvT,
  type CardT,
  NATIVE_ACT_TYPE,
  ownValue,
  type ThreadStatusT,
  type ThreadT,
} from '@talos-app/protocol'
import { LoopSteps } from '@talos-app/protocol/event-loop-stall'
import type Database from 'better-sqlite3'
import type { Clock, CryptoService, Logger } from '../services.ts'
import { readConfig, readSentConfig, writeConfig } from './config-rows.ts'
import { openJson, sealJson } from './crypto.ts'
import { DeletedThreads } from './deleted-threads.ts'
import { heldProblemsToKeep, outboxTtl, queuedShots, seqsOfFrames, waitingProblems } from './held-problems.ts'
import { expiredMedia, type MediaRow } from './media-blobs.ts'
import { readMediaRow, totalMediaBytes, uploadedBytesSince } from './media-row.ts'
import { keptKey } from './needs-you-kept.ts'
import {
  type OpenedOutboxRow,
  oldestUndelivered,
  outboxAllRows,
  outboxDepthOf,
  outboxDueRows,
  unreadableOwner,
} from './outbox-rows.ts'
import { dropPushLast } from './push-last.ts'
import { DAY_MS } from './util.ts'
import { WentBack } from './went-back.ts'

export type { MediaRow } from './media-blobs.ts'

/**
 * Owner frames that wait for the Mac (D38): everything stored for both sides, and the owner's own content that is
 * bridge-only: a share, a Reply or Approve tapped on a notification (`native.act`), and a settings change that carries
 * the bug webhook address (`config.patch`, kept from devices by hub-config.ts).
 */
const OWNER_FRAME_SQL =
  "(e.audience = 'both' or (e.audience = 'bridge' and o.type in ('share.item', 'native.act', 'config.patch')))"
const WORK_FRAME_SQL = "'hook.event', 'hook.digest', 'peer.message'"

export type Audience = 'app' | 'bridge' | 'both'
export type StoredFrame = Record<string, unknown> & {
  type: string
  id: string
  relay: { seq: number; received_at: string }
}
export type OutboxRow = {
  frame_id: string
  seq: number
  type: string
  consumable: number
  delivered: number
  attempts: number
  next_try_at: number
  created_at: number
  expires_at: number
  /** Set when the stored frame would not open: the resend queries skip the row (migration 0024). */
  quarantined_at: number | null
}
export type PushDevice = { deviceId: string; token: string; env: ApnsEnvT; mark?: string }
export type NativeGrantRow = { deviceId: string; encPub: string; actPub: string; grantJson: string; exp: number }
export type PushSub = { endpoint: string; keys: { p256dh: string; auth: string } }

/** How long a media row flagged evicted stays (so the app can still rehydrate it from the Mac). */
const EVICTED_MEDIA_ROW_MS = 90 * 86_400_000

export type RelayStep =
  | 'sizing missed messages'
  | 'reading recent messages'
  | 'checking delivery marks'
  | 'summarizing chats'
  | 'reading a page of messages'
  | 'reading waiting messages'
  | 'resending waiting messages'
  | 'retrying delivery'
  | 'clearing old messages'
  | 'clearing old reports'
  | 'clearing old pages'
  | 'clearing old files'
  | 'checking free space'
  | 'clearing old backups'

export class Store {
  readonly steps = new LoopSteps<RelayStep>()
  readonly wentBack = new WentBack(this)
  // Reuse the statements on every ping and message. Only the SQL stays here, never a result or a frame.
  private readonly sequence
  private readonly readState
  private readonly listStateKeys
  private readonly resendPending
  private readonly lookupSeen
  private readonly insertEvent
  constructor(
    readonly db: Database.Database,
    readonly crypto: CryptoService,
    private clock: Clock,
    private log?: Pick<Logger, 'error'>,
  ) {
    this.sequence = db.prepare("select coalesce(max(seq), 0) from sqlite_sequence where name = 'core_events'").pluck()
    this.readState = db.prepare('select value from core_state where key = ?').pluck()
    this.listStateKeys = db.prepare('select key from core_state where substr(key, 1, ?) = ?').pluck()
    this.resendPending = db.prepare(
      "select 1 from core_outbox where delivered = 0 and expires_at > ? and type != 'problem.item' and quarantined_at is null limit 1",
    )
    this.lookupSeen = db
      .prepare('select seq from core_dedup where key = ? union all select seq from core_events where frame_id = ?')
      .pluck()
    this.insertEvent = db.prepare(
      'insert into core_events (frame_id, type, thread_id, audience, counts_unread, body, created_at) values (?, ?, ?, ?, ?, ?, ?)',
    )
    this.deleted = new DeletedThreads(db, () => this.getConfig())
  }
  readonly deleted: DeletedThreads

  // ---- events (the replay buffer) ------------------------------------------------------------------------------

  /** Stamps `frame` with the next seq, stores it encrypted and returns the stamped frame (a copy). A deleted thread's never counts. */
  appendEvent(args: {
    frame: Record<string, unknown>
    audience: Audience
    threadId?: string | undefined
    countsUnread?: boolean
  }): StoredFrame {
    const now = this.clock.now()
    const frameId = String(args.frame.id)
    const counts = args.countsUnread === true && !(args.threadId && this.deleted.has(args.threadId))
    const tx = this.db.transaction(() => {
      // Read the AUTOINCREMENT high-water mark inside the write transaction, including jumps after a restore.
      // SQLite still assigns the number. Never commit a sealed frame under a different one.
      const seq = this.maxSeq() + 1
      const stamped = { ...args.frame, relay: { seq, received_at: new Date(now).toISOString() } } as StoredFrame
      const body = sealJson(this.crypto, stamped, `core_events:${frameId}`)
      const info = this.insertEvent.run(
        frameId,
        String(args.frame.type),
        args.threadId ?? null,
        args.audience,
        counts ? 1 : 0,
        body,
        now,
      )
      if (info.lastInsertRowid !== seq) throw new Error('unexpected event sequence')
      this.wentBack.onAppend(seq)
      return stamped
    })
    return tx.immediate()
  }

  private openEvent(row: { frame_id: string; body: Buffer }): StoredFrame {
    return openJson<StoredFrame>(this.crypto, row.body, `core_events:${row.frame_id}`)
  }

  getEventBySeq(seq: number): StoredFrame | null {
    const row = this.db.prepare('select frame_id, body from core_events where seq = ?').get(seq) as
      | { frame_id: string; body: Buffer }
      | undefined
    return row ? this.openEvent(row) : null
  }

  getEventByFrameId(frameId: string): (StoredFrame & { _thread: string | null }) | null {
    const row = this.db.prepare('select frame_id, body, thread_id from core_events where frame_id = ?').get(frameId) as
      | { frame_id: string; body: Buffer; thread_id: string | null }
      | undefined
    return row ? { ...this.openEvent(row), _thread: row.thread_id } : null
  }

  /** App-visible frames with seq > since, ascending. */
  appEventsAfter(since: number, limit: number): StoredFrame[] {
    const rows = this.db
      .prepare(
        "select frame_id, body from core_events where seq > ? and audience in ('app', 'both') order by seq limit ?",
      )
      .all(since, limit) as Array<{ frame_id: string; body: Buffer }>
    return rows.map((r) => this.openEvent(r))
  }

  maxSeq(): number {
    return this.sequence.get() as number
  }

  /**
   * One past the highest app-visible seq a sweep ever deleted, or null when none was. A device that holds every app frame
   * below it missed nothing, however many bridge-only frames (session control, hooks, shares) went after them. A relay
   * whose sweeps ran before this mark existed falls back to floor() until its first sweep seeds the mark.
   */
  appFloor(): number | null {
    const v = this.getState('app_floor')
    if (v === null) return this.floor()
    const n = Number(v)
    return n > 0 ? n : null
  }

  /** Lowest seq the buffer still holds, or null when nothing was ever pruned. */
  floor(): number | null {
    const v = this.getState('floor')
    return v === null ? null : Number(v)
  }

  /** Events of a thread that form chat history (a card's creation too: its row is the card's place), newest first. */
  threadEvents(threadId: string, beforeSeq: number | null, limit: number): StoredFrame[] {
    const rows = this.db
      .prepare(
        `select frame_id, body from core_events
         where thread_id = ? and seq < ? and type in ('message', 'voice_note', 'reply', 'message.stored', 'card.create')
         order by seq desc limit ?`,
      )
      .all(threadId, beforeSeq ?? Number.MAX_SAFE_INTEGER, limit) as Array<{ frame_id: string; body: Buffer }>
    return rows.map((r) => this.openEvent(r))
  }

  unreadByThread(): Record<string, number> {
    const rows = this.db
      .prepare(
        `select e.thread_id t, count(*) n from core_events e
         left join core_read r on r.thread_id = e.thread_id
         where e.counts_unread = 1 and e.seq > coalesce(r.up_to_seq, 0) and e.thread_id is not null
         group by e.thread_id`,
      )
      .all() as Array<{ t: string; n: number }>
    const out: Record<string, number> = Object.fromEntries(rows.map((r) => [r.t, r.n]))
    // A thread the owner marked unread whose counting rows have all left the buffer still reads as one unread.
    for (const t of this.manualUnread()) out[t] = Math.max(ownValue(out, t) ?? 0, 1)
    return out
  }

  /** Threads the owner marked unread by hand (D36). Cleared by the next `thread.read`. */
  manualUnread(): string[] {
    const rows = this.db.prepare("select key from core_state where key like 'manual_unread:%'").all() as Array<{
      key: string
    }>
    return rows.map((r) => r.key.slice('manual_unread:'.length))
  }

  /**
   * Mark unread (D36). `setRead` only ever rises, so this is the one place the read mark goes DOWN: to just under the
   * thread's newest counting row, so exactly that row reads as unread. When no counting row is left (they aged out of the
   * 7-day buffer) there is nothing to put the mark under, so a manual flag stands in for it: the thread reads as one
   * unread until the next `thread.read`. Returns the new mark (absent for the flag case) and the thread's unread count.
   */
  markUnread(threadId: string): { up_to_seq?: number; count: number } {
    const tx = this.db.transaction(() => {
      const last = this.db
        .prepare('select max(seq) m from core_events where thread_id = ? and counts_unread = 1')
        .get(threadId) as { m: number | null }
      if (last.m === null) {
        this.setState(`manual_unread:${threadId}`, '1')
        return { count: Math.max(ownValue(this.unreadByThread(), threadId) ?? 0, 1) }
      }
      this.db.prepare('delete from core_state where key = ?').run(`manual_unread:${threadId}`)
      const mark = last.m - 1
      this.db
        .prepare(
          'insert into core_read (thread_id, up_to_seq) values (?, ?) on conflict(thread_id) do update set up_to_seq = excluded.up_to_seq',
        )
        .run(threadId, mark)
      return { up_to_seq: mark, count: ownValue(this.unreadByThread(), threadId) ?? 1 }
    })
    return tx()
  }

  /** Each thread's read mark (the highest `thread.read` up_to_seq seen). */
  readByThread(): Record<string, number> {
    const rows = this.db.prepare('select thread_id t, up_to_seq n from core_read').all() as Array<{
      t: string
      n: number
    }>
    return Object.fromEntries(rows.map((r) => [r.t, r.n]))
  }

  lastEventAtByThread(): Record<string, number> {
    const rows = this.db
      .prepare(
        "select thread_id t, max(created_at) at from core_events where thread_id is not null and audience in ('app','both') group by thread_id",
      )
      .all() as Array<{ t: string; at: number }>
    return Object.fromEntries(rows.map((r) => [r.t, r.at]))
  }

  // ---- seen ids -------------------------------------------------------------------------------------------------
  seen(key: string): number | undefined {
    // An of: id is swept at dedupMs, its event at BUFFER_DAYS.
    return this.lookupSeen.get(key, key.startsWith('of:') ? key.slice(3) : null) as number | undefined
  }
  remember(key: string, seq: number): void {
    this.db
      .prepare('insert or replace into core_dedup (key, seq, created_at) values (?, ?, ?)')
      .run(key, seq, this.clock.now())
  }

  /** A seq-less seen id (schedule frames are never stored, so there is no seq to remember). 0 is not a real seq. */
  rememberSeen(key: string): void {
    this.remember(key, 0)
  }
  /** When a seen id was written (ms), for "once per 24 h" rules. */
  seenAt(key: string): number | undefined {
    const r = this.db.prepare('select created_at from core_dedup where key = ?').get(key) as
      | { created_at: number }
      | undefined
    return r?.created_at
  }

  // ---- bridge outbox ----------------------------------------------------------------------------------------------

  enqueueOutbox(args: { frameId: string; seq: number; type: string; consumable: boolean; ttlMs: number }): void {
    const now = this.clock.now()
    const until = now + outboxTtl(args.type, args.ttlMs)
    this.db
      .prepare(
        'insert or replace into core_outbox (frame_id, seq, type, consumable, delivered, attempts, next_try_at, created_at, expires_at) values (?, ?, ?, ?, 0, 0, ?, ?, ?)',
      )
      .run(args.frameId, args.seq, args.type, args.consumable ? 1 : 0, now + 5_000, now, until)
  }

  outboxRow(frameId: string): OutboxRow | undefined {
    return this.db.prepare('select * from core_outbox where frame_id = ?').get(frameId) as OutboxRow | undefined
  }

  /** Frames to (re)send on a bridge hello (outbox-rows.ts: an unreadable row is quarantined, not thrown). */
  outboxAll(): OpenedOutboxRow[] {
    return this.steps.time('reading waiting messages', () =>
      outboxAllRows(this.db, this.clock.now(), (r) => this.openEvent(r), this.log),
    )
  }
  /** Frames whose retry time has come (outbox-rows.ts). */
  outboxDue(now: number): OpenedOutboxRow[] {
    return this.steps.time('reading waiting messages', () =>
      outboxDueRows(this.db, now, (r) => this.openEvent(r), this.log),
    )
  }

  /**
   * Owner frames (a message, a voice note, a card decision, a settings change) the Mac never took that the next sweep is
   * about to delete: the same test `sweep` applies. Short-lived frames (hooks, session control, device notices) are
   * `audience = 'bridge'` and never listed. The bridge-audience frames that are the owner's own are listed too
   * (OWNER_FRAME_SQL).
   *
   * A row the Mac acked `delivered` but never `consumed` (it took the frame, then died before pushing it into Claude) stays
   * in the outbox until the end of the buffer. It is listed only when `withTaken` is true, which the caller sets once the
   * bridge is known to ack in two stages: a bridge that only ever says `delivered` has handled such a frame already.
   */
  undeliveredOwnerDue(
    bufferMs: number,
    withTaken = false,
  ): Array<{ frame_id: string; type: string; thread_id: string | null; body: StoredFrame; taken: boolean }> {
    const now = this.clock.now()
    const rows = this.db
      .prepare(
        `select o.frame_id, o.type, o.delivered, o.seq, e.thread_id, e.body from core_outbox o join core_events e on e.seq = o.seq
         where (o.delivered = 0 or ?) and ${OWNER_FRAME_SQL} and (o.expires_at <= ? or e.created_at < ?) order by o.seq`,
      )
      .all(withTaken ? 1 : 0, now, now - bufferMs) as Array<{
      frame_id: string
      type: string
      delivered: number
      seq: number
      thread_id: string | null
      body: Buffer
    }>
    const out: Array<{ frame_id: string; type: string; thread_id: string | null; body: StoredFrame; taken: boolean }> =
      []
    for (const r of rows) {
      try {
        out.push({
          frame_id: r.frame_id,
          type: r.type,
          thread_id: r.thread_id,
          body: this.openEvent({ frame_id: r.frame_id, body: r.body }),
          taken: r.delivered === 1,
        })
      } catch {
        const body = unreadableOwner(this.db, r) // still reported
        if (body) out.push({ ...r, body, taken: r.delivered === 1 })
      }
    }
    return out
  }

  /**
   * Created-at (ms) of the oldest owner frame still waiting for the Mac, or null. Drives the day-6 warning. `withTaken` is
   * the same switch as in `undeliveredOwnerDue`: also count a frame the Mac took but has not pushed into Claude. `skip`
   * leaves out frames that are not really waiting (a card decision whose card the Mac did decide). A row that no longer
   * opens counts, unless `readableOnly`.
   */
  oldestUndeliveredOwner(
    withTaken = false,
    skip?: (type: string, body: StoredFrame) => boolean,
    readableOnly = false,
  ): number | null {
    const { db, clock } = this
    return oldestUndelivered(db, OWNER_FRAME_SQL, clock.now(), withTaken, (r) => this.openEvent(r), skip, readableOnly)
  }

  /** Bug reports the Mac has not taken, oldest first (held-problems.ts). */
  waitingProblems(): Array<{ created_at: number; frame: StoredFrame }> {
    return waitingProblems(this.db, (r) => this.openEvent(r))
  }

  touchOutbox(frameId: string, nextTryAt: number): void {
    this.db
      .prepare('update core_outbox set attempts = attempts + 1, next_try_at = ? where frame_id = ?')
      .run(nextTryAt, frameId)
  }
  markDelivered(frameId: string): void {
    this.db.prepare('update core_outbox set delivered = 1 where frame_id = ?').run(frameId)
  }
  dropOutbox(frameId: string): void {
    this.db.prepare('delete from core_outbox where frame_id = ?').run(frameId)
  }
  /**
   * Work-content frames (`hook.event`, `hook.digest`, and a peer's `peer.message`) carry a title, summary and sender, and only the Mac needs them. Once the
   * Mac has pushed one into Claude (`consumed`) nothing reads it again, so the relay does not keep its sealed copy for the
   * buffer: the outbox row is gone by then and no app catch-up lists a bridge-only frame.
   */
  dropWorkFrame(frameId: string): void {
    this.db.prepare(`delete from core_events where frame_id = ? and type in (${WORK_FRAME_SQL})`).run(frameId)
  }
  outboxDepth(): number {
    return outboxDepthOf(this.db, this.clock.now())
  }
  /** A delivered frame still counts toward queue depth, but waits for a reconnect. Reports use the slow check. */
  needsResend(): boolean {
    return !!this.resendPending.get(this.clock.now())
  }
  /** Replaces a stored frame's body (used when a hook.event is re-marked `backlog`). */
  rewriteEvent(frame: StoredFrame): void {
    this.db
      .prepare('update core_events set body = ? where seq = ?')
      .run(sealJson(this.crypto, frame, `core_events:${frame.id}`), frame.relay.seq)
  }

  // ---- cards ------------------------------------------------------------------------------------------------------

  /**
   * A new card from the Mac. Its `expires_at` is the Mac's clock; the row's expiry is on the relay's, shifted by the
   * offset the last bridge hello measured (`mac_clock_skew_ms`), so a Mac 15 minutes slow does not hand the owner a
   * 10-minute card that is already dead (bug hunt R12). The signed card itself is never changed.
   */
  putCard(card: CardT): void {
    this.db
      .prepare(
        `insert into core_cards (card_id, thread_id, state, risk, payload_hash, expires_at, card, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(card_id) do update set thread_id = excluded.thread_id, state = excluded.state, risk = excluded.risk,
           payload_hash = excluded.payload_hash, expires_at = excluded.expires_at, card = excluded.card`,
      )
      .run(
        card.id,
        card.thread_id,
        card.state,
        card.risk,
        card.payload_hash,
        this.relayExpiryFor(card),
        sealJson(this.crypto, card, `core_cards:${card.id}`),
        this.clock.now(),
      )
  }
  /** A new card's expiry on the relay's clock: its `expires_at` moved by the Mac's measured offset (see putCard). */
  relayExpiryFor(card: Pick<CardT, 'expires_at'>): number {
    return Date.parse(card.expires_at) + this.macClockSkew()
  }
  /** The relay's clock minus the Mac's, in ms, as the last bridge hello measured it (0 under 5 s). */
  macClockSkew(): number {
    return Number(this.getState('mac_clock_skew_ms') ?? 0) || 0
  }
  /** When the card dies on the relay's clock (see putCard), or null for an unknown card. */
  cardExpiresAt(id: string): number | null {
    const r = this.db.prepare('select expires_at from core_cards where card_id = ?').get(id) as
      | { expires_at: number }
      | undefined
    return r ? r.expires_at : null
  }
  getCard(id: string): CardT | null {
    const r = this.db.prepare('select card from core_cards where card_id = ?').get(id) as { card: Buffer } | undefined
    return r ? openJson<CardT>(this.crypto, r.card, `core_cards:${id}`) : null
  }
  setCardState(id: string, patch: Partial<Pick<CardT, 'state' | 'resolution' | 'result' | 'explain'>>): CardT | null {
    const card = this.getCard(id)
    if (!card) return null
    const next = { ...card, ...patch } as CardT
    // the row keeps the expiry putCard set on the relay's clock
    this.db
      .prepare('update core_cards set state = ?, card = ? where card_id = ?')
      .run(next.state, sealJson(this.crypto, next, `core_cards:${id}`), id)
    return next
  }
  openCards(now: number): CardT[] {
    const rows = this.db
      .prepare(
        "select card_id id, card, expires_at from core_cards where state = 'pending' and expires_at > ? order by created_at",
      )
      .all(now) as Array<{ id: string; card: Buffer; expires_at: number }>
    // each with the relay's own expiry beside it, for the apps (advisory, outside the binding)
    return rows.map((r) => ({
      ...openJson<CardT>(this.crypto, r.card, `core_cards:${r.id}`),
      relay_expires_at: new Date(r.expires_at).toISOString(),
    }))
  }
  allPendingCards(): Array<{ id: string; expires_at: number }> {
    return this.db.prepare("select card_id id, expires_at from core_cards where state = 'pending'").all() as Array<{
      id: string
      expires_at: number
    }>
  }

  // ---- threads, status, meta, read cursors ----------------------------------------------------------------------

  upsertThread(thread: ThreadT): void {
    this.db
      .prepare('insert or replace into core_threads (thread_id, thread, archived, updated_at) values (?, ?, ?, ?)')
      .run(
        thread.id,
        sealJson(this.crypto, thread, `core_threads:${thread.id}`),
        thread.archived ? 1 : 0,
        this.clock.now(),
      )
  }
  archiveThread(id: string): void {
    const t = this.listThreads().find((x) => x.id === id)
    if (t) this.upsertThread({ ...t, archived: true })
  }
  listThreads(): ThreadT[] {
    const rows = this.db.prepare('select thread_id id, thread from core_threads').all() as Array<{
      id: string
      thread: Buffer
    }>
    return rows.map((r) => openJson<ThreadT>(this.crypto, r.thread, `core_threads:${r.id}`))
  }

  setStatus(s: ThreadStatusT, derived = false): void {
    this.db
      .prepare('insert or replace into core_status (thread_id, state, label, since, derived) values (?, ?, ?, ?, ?)')
      .run(
        s.thread_id,
        s.state,
        s.label ? sealJson(this.crypto, s.label, `core_status:${s.thread_id}`) : null,
        Date.parse(s.since),
        derived ? 1 : 0,
      )
    this.deleteState(keptKey(s.thread_id)) // this status is newer than a mark an answered card ended (needs-you-kept.ts)
  }
  getStatus(threadId: string): (ThreadStatusT & { derived: boolean }) | null {
    const r = this.db.prepare('select * from core_status where thread_id = ?').get(threadId) as
      | { thread_id: string; state: ThreadStatusT['state']; label: Buffer | null; since: number; derived: number }
      | undefined
    return r ? this.rowStatus(r) : null
  }
  allStatuses(): ThreadStatusT[] {
    const rows = this.db.prepare('select * from core_status').all() as Array<{
      thread_id: string
      state: ThreadStatusT['state']
      label: Buffer | null
      since: number
      derived: number
    }>
    return rows.map((r) => {
      const { derived: _d, ...s } = this.rowStatus(r)
      return s
    })
  }
  private rowStatus(r: {
    thread_id: string
    state: ThreadStatusT['state']
    label: Buffer | null
    since: number
    derived: number
  }) {
    return {
      thread_id: r.thread_id,
      state: r.state,
      ...(r.label ? { label: openJson<string>(this.crypto, r.label, `core_status:${r.thread_id}`) } : {}),
      since: new Date(r.since).toISOString(),
      derived: Boolean(r.derived),
    }
  }

  setReceipt(messageId: string, receipt: 'waiting' | 'delivered' | 'seen' | 'not_delivered', threadId?: string): void {
    this.db
      .prepare(
        `insert into core_message_meta (message_id, thread_id, receipt, updated_at) values (?, ?, ?, ?)
         on conflict(message_id) do update set receipt = excluded.receipt, updated_at = excluded.updated_at,
           thread_id = coalesce(core_message_meta.thread_id, excluded.thread_id)`,
      )
      .run(messageId, threadId ?? null, receipt, this.clock.now())
  }
  setTranscript(messageId: string, transcript: { text: string; engine: string; status: string }): void {
    this.db
      .prepare(
        `insert into core_message_meta (message_id, transcript, updated_at) values (?, ?, ?)
         on conflict(message_id) do update set transcript = excluded.transcript, updated_at = excluded.updated_at`,
      )
      .run(messageId, sealJson(this.crypto, transcript, `core_message_meta:${messageId}`), this.clock.now())
  }
  getMeta(messageId: string): {
    receipt?: 'waiting' | 'delivered' | 'seen' | 'not_delivered'
    transcript?: { text: string; engine: string; status: 'pending' | 'done' | 'failed' }
  } {
    const r = this.db
      .prepare('select receipt, transcript from core_message_meta where message_id = ?')
      .get(messageId) as
      | {
          receipt: 'waiting' | 'delivered' | 'seen' | 'not_delivered' | null
          transcript: Buffer | null
        }
      | undefined
    if (!r) return {}
    return {
      ...(r.receipt ? { receipt: r.receipt } : {}),
      ...(r.transcript ? { transcript: openJson(this.crypto, r.transcript, `core_message_meta:${messageId}`) } : {}),
    }
  }

  /** Raise the read mark, never past the newest seq (an app ahead of the relay would hide later replies); returns the mark. */
  setRead(threadId: string, upToSeq: number): number {
    const top = this.maxSeq()
    const mark = Math.min(upToSeq, top)
    this.db.prepare('delete from core_state where key = ?').run(`manual_unread:${threadId}`)
    this.db
      .prepare(
        'insert into core_read (thread_id, up_to_seq) values (?, ?) on conflict(thread_id) do update set up_to_seq = max(min(up_to_seq, ?), excluded.up_to_seq)',
      )
      .run(threadId, mark, top)
    return mark
  }

  /** Messages the relay gave up on (D38): sent on `ready`, so a device that was away still learns. */
  notDelivered(): string[] {
    return this.withReceipt('not_delivered')
  }
  /** Messages kept here until their device is paired with the Mac: sent on `ready` too. */
  waitingForPair(): string[] {
    return this.withReceipt('waiting')
  }
  private withReceipt(receipt: 'waiting' | 'not_delivered'): string[] {
    const rows = this.db
      .prepare(
        `select message_id from core_message_meta where receipt in ('waiting','not_delivered') and receipt = ?
         order by updated_at desc limit 200`,
      )
      .all(receipt) as Array<{ message_id: string }>
    return rows.map((r) => r.message_id)
  }

  // ---- state ------------------------------------------------------------------------------------------------------

  getState(key: string): string | null {
    const value = this.readState.get(key) as Buffer | undefined
    return value?.toString('utf8') ?? null
  }
  setState(key: string, value: string): void {
    this.db.prepare('insert or replace into core_state (key, value) values (?, ?)').run(key, Buffer.from(value))
  }
  deleteState(key: string): void {
    this.db.prepare('delete from core_state where key = ?').run(key)
  }
  /** Every state key that starts with `prefix` (a plain prefix, not a LIKE pattern). */
  stateKeys(prefix: string): string[] {
    return this.listStateKeys.all(prefix.length, prefix) as string[]
  }

  getConfig(): AgentConfigT | null {
    return readConfig(this.db, this.crypto)
  }
  /** `sent`: the same config as the Mac sent it, with what this build's parse dropped (getSentConfig). */
  setConfig(config: AgentConfigT, sent: object = config): void {
    writeConfig(this.db, this.crypto, config, sent)
    this.deleted.onConfig(config)
  }
  /** The stored config as the Mac sent it, for devices only; null when there is none for the config in use. */
  getSentConfig(): object | null {
    return readSentConfig(this.db, this.crypto)
  }

  // ---- media rows -------------------------------------------------------------------------------------------------

  putMediaRow(
    r: Omit<MediaRow, 'created_at' | 'evicted' | 'app_csp' | 'blob_name'> &
      Partial<Pick<MediaRow, 'created_at' | 'app_csp' | 'blob_name'>>,
  ): void {
    this.db
      .prepare(
        'insert or replace into core_media (media_id, mime, name, size, sha256, kind, origin, duration_ms, evicted, created_at, app_csp, blob_name) values (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)',
      )
      .run(
        r.media_id,
        r.mime,
        sealJson(this.crypto, r.name, `core_media:${r.media_id}`),
        r.size,
        r.sha256,
        r.kind,
        r.origin,
        r.duration_ms,
        r.created_at ?? this.clock.now(),
        r.app_csp ? sealJson(this.crypto, r.app_csp, `core_media_csp:${r.media_id}`) : null,
        r.blob_name ?? null,
      )
  }
  getMediaRow(id: string): MediaRow | undefined {
    return readMediaRow(this.db, this.crypto, id)
  }
  uploadedBytesSince(since: number): number {
    return uploadedBytesSince(this.db, since)
  }
  totalMediaBytes(): number {
    return totalMediaBytes(this.db)
  }

  // ---- push subscriptions -----------------------------------------------------------------------------------------

  /**
   * `deviceId` is the device whose session subscribed: revoking or signing out that device deletes the row. When a device
   * is named, the row is written only while that device is still pinned and not revoked, in the same statement, so a
   * revoke that lands while the request body was still arriving cannot leave a row behind. Returns false when refused.
   */
  putSub(sub: PushSub, deviceId: string | null = null): boolean {
    const sealed = sealJson(this.crypto, sub, `core_push_subs:${sub.endpoint}`)
    const at = this.clock.now()
    if (deviceId === null) {
      this.db
        .prepare('insert or replace into core_push_subs (endpoint, sub, created_at, device_id) values (?, ?, ?, null)')
        .run(sub.endpoint, sealed, at)
      return true
    }
    return (
      this.db
        .prepare(
          `insert or replace into core_push_subs (endpoint, sub, created_at, device_id)
           select ?, ?, ?, id from auth_devices where id = ? and pinned = 1 and revoked = 0`,
        )
        .run(sub.endpoint, sealed, at, deviceId).changes > 0
    )
  }
  deleteSub(endpoint: string): void {
    this.db.prepare('delete from core_push_subs where endpoint = ?').run(endpoint)
  }
  mayHaveSubs(): boolean {
    try {
      return !!this.db.prepare('select 1 from core_push_subs limit 1').get()
    } catch {
      // Let the normal delivery path count and report a failed read.
      return true
    }
  }
  /**
   * Every readable subscription. A row that no longer decrypts is skipped and reported through `onUnreadable` (its
   * endpoint) so one bad row cannot stop the rest; without a callback it throws, as before. A row that belongs to a
   * device is listed only while that device is pinned and not revoked, so a declined browser gets no pushes.
   */
  listSubs(onUnreadable?: (endpoint: string) => void, exceptDevice?: string): PushSub[] {
    const rows = this.db
      .prepare(
        `select s.endpoint, s.sub from core_push_subs s left join auth_devices d on d.id = s.device_id
         where (s.device_id is null or (d.pinned = 1 and d.revoked = 0)) and (? is null or s.device_id is null or s.device_id != ?)
         order by s.created_at`,
      )
      .all(exceptDevice ?? null, exceptDevice ?? null) as Array<{
      endpoint: string
      sub: Buffer
    }>
    const out: PushSub[] = []
    for (const r of rows) {
      try {
        out.push(openJson<PushSub>(this.crypto, r.sub, `core_push_subs:${r.endpoint}`))
      } catch (e) {
        if (!onUnreadable) throw e
        onUnreadable(r.endpoint)
      }
    }
    return out
  }

  /** True when the device row exists and is not revoked (a cancelled pairing is revoked). Pinned or not. */
  deviceLive(deviceId: string): boolean {
    return this.db.prepare('select 1 from auth_devices where id = ? and revoked = 0').get(deviceId) !== undefined
  }

  // ---- native push devices (APNs) ---------------------------------------------------------------------------------

  /** Registers (or replaces) the device's APNs token. A device has one token; a token belongs to one device. */
  putPushDevice(d: PushDevice): void {
    const hash = createHash('sha256').update(d.token).digest('hex')
    this.db.transaction(() => {
      this.db.prepare('delete from core_push_devices where device_id = ? or token_hash = ?').run(d.deviceId, hash)
      this.db
        .prepare(
          'insert into core_push_devices (token_hash, device_id, env, sealed, created_at) values (?, ?, ?, ?, ?)',
        )
        .run(
          hash,
          d.deviceId,
          d.env,
          sealJson(this.crypto, { token: d.token, ...(d.mark ? { mark: d.mark } : {}) }, `core_push_devices:${hash}`),
          this.clock.now(),
        )
    })()
  }
  deletePushDeviceByDevice(deviceId: string): void {
    this.db.prepare('delete from core_push_devices where device_id = ?').run(deviceId)
  }
  deleteGonePushDevice({ deviceId, token }: PushDevice): void {
    const hash = createHash('sha256').update(token).digest('hex')
    this.db.transaction(() => {
      const removed = this.db
        .prepare('delete from core_push_devices where device_id = ? and token_hash = ?')
        .run(deviceId, hash)
      if (removed.changes) dropPushLast(this.db, deviceId)
    })()
  }
  hasPushDevice(deviceId: string): boolean {
    return Boolean(this.db.prepare('select 1 from core_push_devices where device_id = ?').get(deviceId))
  }
  /** True while the device is pinned, not revoked and still has a push token: asked again right before each send. */
  pushDeviceLive(deviceId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `select 1 from core_push_devices p join auth_devices d on d.id = p.device_id and d.pinned = 1 and d.revoked = 0
           where p.device_id = ?`,
        )
        .get(deviceId),
    )
  }
  // ---- rich notifications (core_native_grants, core_native_acts) ----------------------------------------------------

  putNativeGrant(g: NativeGrantRow): void {
    this.db
      .prepare(
        `insert into core_native_grants (device_id, enc_pub, act_pub, grant_json, exp, created_at) values (?, ?, ?, ?, ?, ?)
         on conflict(device_id) do update set enc_pub = excluded.enc_pub, act_pub = excluded.act_pub,
           grant_json = excluded.grant_json, exp = excluded.exp, created_at = excluded.created_at`,
      )
      .run(g.deviceId, g.encPub, g.actPub, g.grantJson, g.exp, this.clock.now())
  }
  deleteNativeGrant(deviceId: string): void {
    this.db.prepare('delete from core_native_grants where device_id = ?').run(deviceId)
  }
  /** The grant of a device the Mac still trusts, and only while it has not run out. */
  nativeGrant(deviceId: string): NativeGrantRow | null {
    const r = this.db
      .prepare(
        `select g.device_id, g.enc_pub, g.act_pub, g.grant_json, g.exp from core_native_grants g
         join auth_devices d on d.id = g.device_id and d.pinned = 1 and d.revoked = 0
         where g.device_id = ? and g.exp > ?`,
      )
      .get(deviceId, this.clock.now()) as
      | { device_id: string; enc_pub: string; act_pub: string; grant_json: string; exp: number }
      | undefined
    return r
      ? { deviceId: r.device_id, encPub: r.enc_pub, actPub: r.act_pub, grantJson: r.grant_json, exp: r.exp }
      : null
  }
  /**
   * Claims a native action id. `new` the first time; `same` for a retry of the same signed bytes; `conflict` for the same
   * id with different bytes. One statement decides it, so two requests at once cannot both be `new`.
   */
  claimNativeAct(deviceId: string, actId: string, bodyHash: string, ttlMs: number): 'new' | 'same' | 'conflict' {
    const now = this.clock.now()
    this.db.prepare('delete from core_native_acts where expires_at <= ?').run(now)
    const key = `${deviceId}:${actId}`
    const ins = this.db
      .prepare('insert or ignore into core_native_acts (act_key, body_hash, seq, expires_at) values (?, ?, 0, ?)')
      .run(key, bodyHash, now + ttlMs)
    if (ins.changes === 1) return 'new'
    const row = this.db.prepare('select body_hash from core_native_acts where act_key = ?').get(key) as
      | { body_hash: string }
      | undefined
    return row?.body_hash === bodyHash ? 'same' : 'conflict'
  }
  /**
   * Tokens of devices the Mac still trusts: a revoked or un-pinned device gets nothing. A row that no longer decrypts
   * throws, unless the caller passes `onUnreadable`: then that row is skipped and reported, so one bad row does not hide
   * the good devices (the caller must count it as a failed send).
   */
  listPushDevices(onUnreadable?: (deviceId: string) => void): PushDevice[] {
    const rows = this.db
      .prepare(
        `select p.token_hash, p.device_id, p.env, p.sealed from core_push_devices p
         join auth_devices d on d.id = p.device_id and d.pinned = 1 and d.revoked = 0
         order by p.created_at`,
      )
      .all() as Array<{ token_hash: string; device_id: string; env: ApnsEnvT; sealed: Buffer }>
    const out: PushDevice[] = []
    for (const r of rows) {
      try {
        const { token, mark } = openJson<{ token: string; mark?: string }>(
          this.crypto,
          r.sealed,
          `core_push_devices:${r.token_hash}`,
        )
        out.push({ deviceId: r.device_id, env: r.env, token, ...(mark ? { mark } : {}) })
      } catch (e) {
        if (!onUnreadable) throw e
        onUnreadable(r.device_id)
      }
    }
    return out
  }

  /** The opaque reference for a thread (stable, minted on first use): what an APNs payload carries instead of the thread id. */
  pushRef(threadId: string): string {
    const have = this.db.prepare('select ref from core_push_refs where thread_id = ?').get(threadId) as
      | { ref: string }
      | undefined
    if (have) return have.ref
    const ref = `r_${randomBytes(12).toString('base64url')}`
    this.db
      .prepare('insert or ignore into core_push_refs (thread_id, ref, created_at) values (?, ?, ?)')
      .run(threadId, ref, this.clock.now())
    return (this.db.prepare('select ref from core_push_refs where thread_id = ?').get(threadId) as { ref: string }).ref
  }
  threadForPushRef(ref: string): string | null {
    const row = this.db.prepare('select thread_id from core_push_refs where ref = ?').get(ref) as
      | { thread_id: string }
      | undefined
    return row?.thread_id ?? null
  }

  // ---- retention --------------------------------------------------------------------------------------------------

  /** The uploads `sweep` is about to expire, by reading only. One a queued bug report names is left for `sweep` to decide. */
  expiredUploads(cutoff: number): string[] {
    return expiredMedia(
      this.db,
      cutoff,
      queuedShots(this.db, (r) => this.openEvent(r)),
    )
  }

  /**
   * Deletes everything older than the buffer window. Returns the media ids whose files must be removed. Seen ids live
   * 8 days (spec 3.4), except the ids of the Mac's durable frames (`bf:`), which are never deleted: the Mac keeps an
   * unacked reply or card for as long as it takes and resends it with the same id, so a forgotten one is shown and
   * pushed a second time (#1596).
   */
  sweep(args: {
    bufferMs: number
    dedupMs: number
    /** The card an owner frame decides, if it decides one. A decided card is kept while such a frame is still queued. */
    decisionCard: (type: string, body: StoredFrame) => string | undefined
    keepFrames: string[] // outbox frame ids whose report is not made yet: kept for a later sweep
    /** The sweep's one "now". */
    now: number
  }): { mediaIds: string[]; events: number; problemsDropped: number } {
    const now = args.now
    const cutoff = now - args.bufferMs
    const tx = this.db.transaction(() => {
      // Bug reports the Mac has not taken stay past the buffer, and so does each one's screenshot (held-problems.ts).
      const { keepSeqs, keepMedia, problemsDropped } = heldProblemsToKeep(
        this.db,
        (r) => this.openEvent(r),
        now,
        cutoff,
      )
      keepSeqs.push(...seqsOfFrames(this.db, args.keepFrames))
      // A relay that swept before the app floor existed: today's floor is the mark to start from ('0': none pruned).
      if (this.getState('app_floor') === null) this.setState('app_floor', String(this.floor() ?? 0))
      // Look through expired rows only. Otherwise max(seq) can walk back through the whole live buffer.
      const prunedApp = (
        this.db
          .prepare(
            "select max(seq) m from core_events indexed by core_events_created where created_at < ? and audience in ('app', 'both') and seq not in (select value from json_each(?))",
          )
          .get(cutoff, JSON.stringify(keepSeqs)) as { m: number | null }
      ).m
      if (prunedApp !== null) {
        const was = Number(this.getState('app_floor') ?? 0)
        this.setState('app_floor', String(Math.max(was, prunedApp + 1)))
      }
      const ev = this.db
        .prepare('delete from core_events where created_at < ? and seq not in (select value from json_each(?))')
        .run(cutoff, JSON.stringify(keepSeqs))
      if (ev.changes > 0) {
        const min = (this.db.prepare('select min(seq) m from core_events').get() as { m: number | null }).m
        this.setState('floor', String(min ?? this.maxSeq() + 1))
      }
      // A work frame the Mac never took within its own lifetime (an hour for pass-through) goes with its outbox row.
      this.db
        .prepare(
          `delete from core_events where type in (${WORK_FRAME_SQL}) and seq in (select seq from core_outbox where expires_at <= ?)`,
        )
        .run(now)
      this.db
        .prepare(
          'delete from core_outbox where (expires_at <= ? and seq not in (select value from json_each(?))) or seq not in (select seq from core_events)',
        )
        .run(now, JSON.stringify(keepSeqs))
      // A tap refusal can be replayed while its action is still within the buffer window.
      this.db
        .prepare(
          "delete from core_dedup where created_at < ? and key not glob 'bf:*' and (key not glob 'ef:*' or created_at < ?)",
        )
        .run(now - args.dedupMs, cutoff)
      // The report of a lost card decision comes 7 days after the decision, which can be well after the card was made, and
      // it reads the card to see whether the Mac did decide it: so a card stays while a decision about it is still queued.
      const held = new Set<string>()
      const queued = this.db
        .prepare(
          `select o.frame_id, o.type, e.body from core_outbox o join core_events e on e.seq = o.seq
           where o.type in ('card.resolve', ?) and ${OWNER_FRAME_SQL}`,
        )
        .all(NATIVE_ACT_TYPE) as Array<{ frame_id: string; type: string; body: Buffer }>
      for (const q of queued) {
        try {
          const id = args.decisionCard(q.type, this.openEvent({ frame_id: q.frame_id, body: q.body }))
          if (id) held.add(id)
        } catch {} // a row that no longer opens decides nothing here
      }
      this.db
        .prepare(
          "delete from core_cards where state != 'pending' and created_at < ? and card_id not in (select value from json_each(?))",
        )
        .run(cutoff, JSON.stringify([...held]))
      this.db.prepare('delete from core_message_meta where updated_at < ?').run(cutoff)
      // The daily budgets use both timestamps: the file can finish writing after the share started.
      this.db
        .prepare(
          `delete from core_share_uploads where created_at < ?
         and not exists (select 1 from core_media m where m.media_id = core_share_uploads.media_id and m.created_at > ?)`,
        )
        .run(now - DAY_MS, now - DAY_MS)
      const mediaIds = expiredMedia(this.db, cutoff, keepMedia)
      // Evicted rows past 90 days are clutter. Delete before evicting: a row evicted now must outlive removeFiles (#1743).
      this.db.prepare('delete from core_media where evicted = 1 and created_at < ?').run(now - EVICTED_MEDIA_ROW_MS)
      this.db
        .prepare('update core_media set evicted = 1 where media_id in (select value from json_each(?))')
        .run(JSON.stringify(mediaIds))
      return { mediaIds, events: ev.changes, problemsDropped }
    })
    return tx()
  }
}
