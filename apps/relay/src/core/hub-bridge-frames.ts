// The built-in handling of each bridge frame type once the Mac has authed: acks and the outbox, the durable frames it
// sends (replies, cards, config, threads), status, receipts, and routing an error back to the socket that caused it.
// Handlers of the Hub class (hub.ts), which forwards to them. The socket itself is in hub-bridge-conn.ts.
import {
  asReplyOutcome,
  type CardT,
  type Frame,
  type FrameOf,
  goneThreadNotes,
  isShellOpenedText,
  isSpokenFollowUp,
  linkWords,
  MAX_FRAME_BYTES,
  type MessageT,
  markdownToPlain,
  NATIVE_ACT_TYPE,
  newId,
  refusalWhy,
  refusedMessageNote,
  refusedMessageNoteId,
  stripDeviceHidden,
} from '@talos-app/protocol'
import type { RichPushInput } from '../services.ts'
import type { AppRouter } from './apps.ts'
import type { BrowserRouter } from './browser.ts'
import { checkNewCard } from './cards.ts'
import type { EphemeralRouter } from './ephemeral.ts'
import { noteBridgeMain } from './features.ts'
import { cardRich, countsUnread, nativeReplyText, noteThread, threadOf } from './hub-helpers.ts'
import type { AppConn, BridgeConn, HubDeps, Ref } from './hub-types.ts'
import { FrameRejected, REF_TTL_MS } from './hub-types.ts'
import { ownerMessageId } from './hub-undelivered.ts'
import type { LateCards } from './late-cards.ts'
import type { ScheduleRouter } from './schedules.ts'
import { dropSignInCode } from './signin-code.ts'
import type { Store, StoredFrame } from './store.ts'
import type { TermRouter } from './term.ts'
import { mkFrame } from './util.ts'

/** What the bridge-frame handlers use of Hub, and nothing else. Hub builds it in its constructor. */
export type BridgeFramesCtx = {
  d: HubDeps
  refs: Map<string, Ref>
  apps: Map<string, AppConn>
  historyReqs: Map<string, Ref & { frameId: string }>
  historyFrameIds: Map<string, number>
  appRouter: AppRouter
  ephemeral: EphemeralRouter
  term: TermRouter
  browser: BrowserRouter
  schedules: ScheduleRouter
  lateCards: LateCards
  getConfig(): ReturnType<Store['getConfig']>
  /** `sent`: the config as the Mac sent it, for the apps' `ready`. */
  setConfig(config: NonNullable<ReturnType<Store['getConfig']>>, sent: object): void
  cfg(): { default_thread: string }
  threads(): ReadonlyArray<{ id: string }>
  sendBridge(frame: Record<string, unknown>): void
  fanOut(frame: Record<string, unknown>, onlyDeviceId?: string, except?: string): void
  stampForApps(frame: Record<string, unknown>): StoredFrame
  deliverStored(stamped: StoredFrame): void
  broadcastPresence(): void
  notify(intent: Parameters<HubDeps['push']['notify']>[0], rich?: RichPushInput): void
  scheduleCardExpiry(cardId: string, expiresAt: number): void
  addedInheritedThread(frame: Frame): string | undefined
  rollbackRejectedResolve(frame: FrameOf<'error'>): void
  nativeApproveCard(body: unknown): string | undefined
  noteTwoStageBridge(): void
  startQueuedTimer(seq: number, type: string): void
  clearQueuedTimer(msgId: string): void
  clearThreadQueued(threadId: string): void
  clearDerivedQueued(threadId: string): void
  cardUpdated(cardId: string, before: CardT | null, deferred: Array<() => void>): void
  relabelQueued(): void
}

export const bridgeFrames = {
  async onBridgeFrameBuiltin(
    this: BridgeFramesCtx,
    _b: BridgeConn,
    frame: Frame,
    raw: Record<string, unknown>,
  ): Promise<void> {
    const store = this.d.store
    switch (frame.type) {
      case 'ping':
        return this.sendBridge(mkFrame(this.d.clock, 'pong', { nonce: frame.nonce, server_seq: store.maxSeq() }))
      case 'pong':
        return this.lateCards.onPong(frame.nonce)
      case 'hello':
        return
      case 'ack': {
        // A schedule frame's ack has no seq and no outbox row: it goes to the socket that sent the frame.
        const ref = this.refs.get(frame.ref)
        if (ref?.volatile) {
          if (this.d.clock.now() - ref.at <= REF_TTL_MS) this.apps.get(ref.socketId)?.conn.send(JSON.stringify(raw))
          return
        }
        return bridgeFrames.onBridgeAck.call(this, frame)
      }
      case 'app.response':
        return this.appRouter.onResponse(frame, raw)
      // a pairing code, once, to the one socket that sent the approving card.resolve: never stored, queued, pushed or answered
      case 'card.code':
        return bridgeFrames.onCardCode.call(this, frame, raw)
      // the terminal stream (core/term.ts): only to the socket the view is bound to, never stored
      case 'term.opened':
      case 'term.key':
      case 'term.out':
      case 'term.input_ack':
      case 'term.closed':
        return this.term.onBridge(frame, raw)
      // the browser stream (core/browser.ts): only to the socket the view is bound to, never stored
      case 'browser.frame':
      case 'browser.tabs':
      case 'browser.install':
      case 'browser.closed':
        return this.browser.onBridge(frame, raw)
      case 'schedules.snapshot':
      case 'schedule.detail':
      case 'heartbeat.test_result':
        return this.schedules.onBridgeResponse(frame, raw)
      case 'schedule.status':
        return this.schedules.onStatus(frame, raw)
      case 'replay.request': {
        const wanted = new Set(frame.ids)
        for (const row of store.outboxAll())
          if (wanted.has(row.frame_id) && (row.consumable || !row.delivered)) this.deliverStored(row.frame)
        return
      }
      case 'error':
        return bridgeFrames.forwardError.call(this, frame, raw)
      case 'receipt':
        return bridgeFrames.onReceipt.call(this, frame, raw)
      case 'turn.push': {
        // a dedicated thread's one push at the end of its agent's turn (protocol turn-push.ts): its replies went out silent. Deduped
        // by the frame id like any durable frame (the bridge resends it until acked); nothing is stored for the apps, the replies are
        // already in the thread. It is a reply's push in every way, so quiet hours, thread alerts and the outcome words apply.
        const key = `bf:${frame.id}`
        if (store.seen(key) === undefined) {
          store.rememberSeen(key)
          const outcome = asReplyOutcome(frame.outcome)
          this.notify(
            { template: 'reply', thread_id: frame.thread_id, ...(outcome ? { outcome } : {}) },
            frame.text ? { text: frame.text } : undefined,
          )
        }
        return this.sendBridge(mkFrame(this.d.clock, 'ack', { ref: frame.id }))
      }
      case 'quiet.lines': {
        // ephemeral: sent now to the apps that listed the feature, never stored, queued or counted
        const text = JSON.stringify(raw)
        for (const a of this.apps.values()) if (a.authed && !a.limited && a.quietLines) a.conn.send(text)
        return
      }
      case 'reply.partial': {
        // the reply being written: `writing` is sent now to the visible apps that listed the feature, `gone` to every one that did (a hidden
        // app may hold an old row); nothing is kept for a later app, counted, pushed or logged
        const text = JSON.stringify(raw)
        const gone = frame.state === 'gone'
        for (const a of this.apps.values())
          if (a.authed && !a.limited && a.replyPartial && (gone || a.visible)) a.conn.send(text)
        return
      }
      case 'session.thread_inventory': {
        // sent now to the apps that listed the feature and kept in memory for one that connects later (thread-lists.ts); never durable or counted
        const text = JSON.stringify(raw)
        this.ephemeral.threadLists.keep(frame.thread_id, text)
        for (const a of this.apps.values()) if (a.authed && !a.limited && a.threadCommands) a.conn.send(text)
        return
      }
      case 'status': {
        store.setStatus(frame)
        this.clearThreadQueued(frame.thread_id)
        return this.fanOut(raw)
      }
      // every answer in V2_READ_RESPONSE_FRAME_TYPES goes here (test/core/files-sent-relay.test.ts): without its case,
      // files.sent_list was dropped and the app said the Mac was offline. secret.result answers a sealed secret.give and is never stored
      case 'search.results':
      case 'memory.listing':
      case 'memory.file':
      case 'memory.results':
      case 'memory.graph_result':
      case 'readiness.response':
      case 'mcp_sign_in_started':
      case 'mcp_sign_in_completed':
      case 'thread.trace.response':
      case 'speak.result':
      case 'fs.listing':
      case 'files.listing':
      case 'files.file':
      case 'bug.context_result':
      case 'agents_md.file':
      case 'files.put_result':
      case 'files.folder_result':
      case 'files.sent_list':
      case 'memory.folders_result':
      case 'mcp_added.result':
      case 'waiting.result':
      case 'nyx.read_result':
      case 'voice.local_result':
      case 'secret.keys_result':
      case 'secret.result':
        return this.ephemeral.onResponse(frame, raw)
      case 'health.beat':
        // WP-V1 (core/health.ts) reads it through a bridge handler; the relay keeps the last one (V2.3, rule 1)
        this.d.store.setState('health_beat', JSON.stringify(frame.beat))
        // Main's state is in presence (the app's sign-in banner): a change goes out at once
        if (noteBridgeMain(this.d.store, frame.beat.main)) {
          this.broadcastPresence()
          this.relabelQueued()
        }
        return
      case 'history.page': {
        const ref = this.historyReqs.get(frame.request_id)
        this.historyReqs.delete(frame.request_id)
        const a = ref ? this.apps.get(ref.socketId) : undefined
        // The Mac keeps no receipts: each row gets the one this relay stores for it, by message id, and nothing else changes.
        const rows = Array.isArray(raw.messages) ? (raw.messages as Array<Record<string, unknown>>) : []
        const messages = rows.map((m) => {
          const receipt = typeof m.id === 'string' ? this.d.store.getMeta(m.id).receipt : undefined
          return receipt ? { ...m, receipt } : m
        })
        const page: Record<string, unknown> = { ...raw, messages }
        // The receipts can push a page the Mac cut to the cap over it, and the relay refuses an oversize frame: rows go from the
        // end away from where the client started, as the Mac's own cut does (it keeps the newest end; `after_id` keeps the
        // oldest; a context view keeps its anchor and the rows nearest it), and `has_more` / `has_newer` say so.
        const anchor = typeof raw.anchor_id === 'string' ? raw.anchor_id : undefined
        while (messages.length > 1 && Buffer.byteLength(JSON.stringify(page)) > MAX_FRAME_BYTES) {
          const at = anchor ? messages.findIndex((m) => m.id === anchor) : -1
          const newer = at >= 0 ? at < messages.length - 1 - at : ref?.forward === true
          if (newer) {
            messages.pop()
            page.has_newer = true
          } else if (
            ref?.scrollBack &&
            messages[0]?.seq !== undefined &&
            !messages.slice(1).some((m) => m.seq !== undefined)
          ) {
            // the app's cursor is the lowest seq it is shown: the last numbered row stays, and the oldest row after it goes
            // (the Mac's own cut keeps its cursor row the same way)
            messages.splice(1, 1)
          } else {
            messages.shift()
            page.has_more = true
          }
        }
        if (a?.authed) a.conn.send(JSON.stringify(page))
        return
      }
      case 'reply':
      case 'card.create':
      case 'card.update':
      case 'transcript':
      case 'thread.upsert':
      case 'thread.archive':
      case 'config.sync':
      case 'inbox.update':
      case 'app.update':
      case 'device.pinned': {
        // An ok pin for a device the relay does not accept (unknown, revoked, or its pairing cancelled; the auth handler's rule):
        // storing it, fanning it out and pushing "New device pinned" would be a false security notice. Ack and drop it.
        if (frame.type === 'device.pinned' && frame.ok && !this.d.store.deviceLive(frame.device_id)) {
          this.sendBridge(mkFrame(this.d.clock, 'ack', { ref: frame.id }))
          return
        }
        try {
          const { seq } = bridgeFrames.processBridgeDurable.call(this, frame, raw)
          this.sendBridge(mkFrame(this.d.clock, 'ack', { ref: frame.id, seq }))
        } catch (e) {
          if (e instanceof FrameRejected) {
            this.sendBridge(mkFrame(this.d.clock, 'error', { ref: frame.id, code: e.code, message: e.message }))
          } else throw e
        }
        return
      }
      default:
        return
    }
  },

  /**
   * `card.code`: the Mac's pairing code for a `peer link` card (protocol frames-cards.ts, feature card-code/1). It goes to the socket that
   * sent the card's own `card.resolve` (`ref` is that frame's id, found in the table that returns an `error{ref}` to its asker), only
   * while that socket is alive and its page listed the feature, and only when `ref` is the stored tap of THIS card, within the tap's
   * ten minutes. Anything else drops it. Nothing is written or remembered, nothing is sent back (an error here could be shown as a thread
   * message and would carry nothing useful), and `raw` goes out untouched: no `relay.seq`, no events row, no card row, no push.
   */
  onCardCode(this: BridgeFramesCtx, frame: FrameOf<'card.code'>, raw: Record<string, unknown>): void {
    const ref = this.refs.get(frame.ref)
    if (!ref || ref.volatile || this.d.clock.now() - ref.at > REF_TTL_MS) return
    const a = this.apps.get(ref.socketId)
    if (!a?.authed || a.limited || !a.cardCode) return
    const tap = this.d.store.getEventByFrameId(frame.ref) as { type?: unknown; card_id?: unknown } | null
    if (tap?.type !== 'card.resolve' || tap.card_id !== frame.card_id) return
    a.conn.send(JSON.stringify(raw))
  },

  /** The bridge acked a frame it received (`delivered`) or pushed into Claude (`consumed`). */
  onBridgeAck(this: BridgeFramesCtx, frame: FrameOf<'ack'>): void {
    if (frame.stage === 'consumed') this.noteTwoStageBridge()
    const row = this.d.store.outboxRow(frame.ref)
    if (!row) return
    if (frame.stage === 'consumed') {
      this.d.store.dropOutbox(frame.ref)
      this.d.store.dropWorkFrame(frame.ref)
      if (row.type === 'card.resolve') dropSignInCode(this.d.store, frame.ref)
      this.startQueuedTimer(row.seq, row.type)
    } else {
      this.d.store.markDelivered(frame.ref)
      if (!row.consumable) this.d.store.dropOutbox(frame.ref)
    }
    this.broadcastPresence()
  },

  /**
   * `delivered` / `seen` from the Mac. A receipt that moves a message this relay holds forward is stored for apps, in
   * the same transaction as the message's meta, so a device that was away (the phone that sent it, now in the
   * background) gets it in its catch-up (and with it, the message's undo point); before, it was only sent to the sockets open at that moment and the row stayed
   * on "Sent". Anything else is passed on live as it always was and not stored: a repeat, a `delivered` after `seen`,
   * or a message id this relay never took.
   */
  onReceipt(this: BridgeFramesCtx, frame: FrameOf<'receipt'>, raw: Record<string, unknown>): void {
    const store = this.d.store
    const meta = store.getMeta(frame.message_id)
    const before = meta.receipt
    const known = store.seen(`cm:${frame.message_id}`) !== undefined
    if (frame.state === 'waiting') {
      // The Mac says so on every hello. Only a message this relay took, and that nothing was said about yet, starts to wait:
      // never one that was delivered, refused or given up on.
      if (!known || before !== undefined) return
      const waits = store.db.transaction(() => {
        store.setReceipt(frame.message_id, 'waiting')
        return this.stampForApps(mkFrame(this.d.clock, 'receipt', { message_id: frame.message_id, state: 'waiting' }))
      })()
      this.clearQueuedTimer(frame.message_id) // the Mac is not busy with it
      this.noteTwoStageBridge() // it took the message without handling it: at the end of the buffer that is reported, not dropped silently
      this.fanOut(waits)
      return
    }
    const forward = before !== frame.state && !(before === 'seen' && frame.state === 'delivered')
    // A message's undo point (undo.ts), only for a message this relay took and in a state it knows: anything else is
    // never kept or passed on. It is kept whenever it is new, even on a receipt that moves nothing forward (the bridge
    // sends a second `delivered` for a point recorded after the hand-over), and stored for apps with the receipt state
    // the message already has, so a `delivered` after `seen` never takes the row back.
    const undo = known ? frame.undo : undefined
    const { undo: _dropped, ...plain } = raw
    if (undo && meta.undo?.state !== undo.state) {
      const shown = forward ? frame.state : (before ?? frame.state)
      const stamped = store.db.transaction(() => {
        if (forward) store.setReceipt(frame.message_id, frame.state)
        store.setUndo(frame.message_id, undo.state)
        return this.stampForApps(mkFrame(this.d.clock, 'receipt', { message_id: frame.message_id, state: shown, undo }))
      })()
      if (frame.state === 'seen') this.clearQueuedTimer(frame.message_id)
      this.fanOut(stamped)
      return
    }
    if (!known || !forward) {
      // a repeat, or a `delivered` after `seen`, never takes a message this relay holds back
      if (!known) store.setReceipt(frame.message_id, frame.state)
      if (frame.state === 'seen') this.clearQueuedTimer(frame.message_id)
      // a `delivered` after `seen` is not passed on either: an app that already shows Seen would step back to Delivered
      if (known && before === 'seen' && frame.state === 'delivered') return
      this.fanOut(undo ? raw : plain)
      return
    }
    // a step forward carries the point the message already has, so the newest stored receipt never reads as "none"
    const mark = undo ?? meta.undo
    const stamped = store.db.transaction(() => {
      store.setReceipt(frame.message_id, frame.state)
      return this.stampForApps(
        mkFrame(this.d.clock, 'receipt', {
          message_id: frame.message_id,
          state: frame.state,
          ...(mark ? { undo: mark } : {}),
        }),
      )
    })()
    if (frame.state === 'seen') this.clearQueuedTimer(frame.message_id)
    this.fanOut(stamped)
  },

  /** Durable frames from the bridge, over the socket or POST /bridge/post. Idempotent on the frame id. */
  processBridgeDurable(
    this: BridgeFramesCtx,
    frame: Frame,
    raw: Record<string, unknown>,
  ): { seq: number; duplicate: boolean } {
    const store = this.d.store
    const dup = store.seen(`bf:${frame.id}`)
    if (dup !== undefined) return { seq: dup, duplicate: true }
    const threadId = threadOf(raw)
    // The plain explanation of a permission card rides a card.update that repeats the card's state (older apps require the
    // field). It only fills in the stored card's explanation, and only while the card is pending and still waiting for one
    // (first answer wins); it never moves the card. The frame the apps get carries the card's real state, so an older app that
    // applies the state in it does not reopen a card the owner has already answered.
    let stored = raw
    const explainOnly =
      frame.type === 'card.update' && frame.explain !== undefined && !frame.resolution && !frame.result
        ? frame
        : undefined
    if (explainOnly) {
      const known = store.getCard(explainOnly.card_id)
      if (known) stored = { ...raw, state: known.state }
    }
    // Phones and the web app get the config without what the relay keeps to itself (`devices: false` settings); the relay's own
    // copy (setConfig below, store.setConfig) keeps the full value.
    // The copy is made from the config as the bridge sent it, not from this relay's parse of it: the parse drops every key this
    // build does not know (a newer bridge's setting, the legacy `mirror` an older app still requires). It is also kept as sent,
    // so a device that reconnects gets the same in `ready`.
    const sentConfig = frame.type === 'config.sync' ? ((raw.config ?? frame.config) as Record<string, unknown>) : null
    if (sentConfig) stored = { ...stored, config: stripDeviceHidden(sentConfig) }
    let reject: string | null = null
    if (frame.type === 'card.create') reject = checkNewCard(frame.card)
    if (reject) throw new FrameRejected('bad_frame', `card rejected: ${reject}`)
    // The apps get the relay's own expiry beside the card (Mac clock offset applied), stored with it so a catch-up has it too.
    // A value the Mac put there is replaced: only the relay sets it.
    if (frame.type === 'card.create')
      stored = {
        ...stored,
        card: {
          ...(stored.card as Record<string, unknown>),
          relay_expires_at: new Date(store.relayExpiryFor(frame.card)).toISOString(),
        },
      }
    const inherited = this.addedInheritedThread(frame)
    if (inherited) throw new FrameRejected('bad_frame', `thread id "${inherited}" is a name every object already has`)

    // The event, the seen id and the frame's own row are one transaction. If any write fails nothing is kept, no
    // dedupe id included, so the bridge's resend of the same frame is a first attempt and not an ack for nothing.
    // The pushes and timers come after the commit.
    let applyConfig = false
    const after: Array<() => void> = []
    const stamped = store.db.transaction((): StoredFrame => {
      const s = store.appendEvent({ frame: stored, audience: 'app', threadId, countsUnread: countsUnread(raw) })
      store.remember(`bf:${frame.id}`, s.relay.seq)
      switch (frame.type) {
        case 'card.create':
          store.putCard(withoutRelayExpiry(frame.card)) // only the relay sets it, on what the apps get
          break
        case 'card.update': {
          if (explainOnly) {
            const known = store.getCard(explainOnly.card_id)
            if (
              known?.state === 'pending' &&
              known.explain?.status === 'pending' &&
              explainOnly.explain?.status !== 'pending'
            )
              store.setCardState(explainOnly.card_id, { explain: explainOnly.explain })
            break
          }
          const before = store.getCard(frame.card_id)
          store.setCardState(frame.card_id, {
            state: frame.state,
            ...(frame.resolution ? { resolution: frame.resolution } : {}),
            ...(frame.result ? { result: frame.result } : {}),
          })
          this.cardUpdated(frame.card_id, before, after)
          break
        }
        case 'transcript':
          store.setTranscript(frame.message_id, { text: frame.text, engine: frame.engine, status: frame.status })
          break
        case 'thread.upsert':
          store.upsertThread(frame.thread)
          break
        case 'thread.archive':
          store.archiveThread(frame.thread_id)
          break
        case 'config.sync':
          // The signed Mac is the config's only writer and its frames arrive in order, so its sync is taken whatever
          // its rev: a restored or re-initialised config.json legitimately goes back to a lower rev.
          store.setConfig(frame.config, sentConfig ?? frame.config)
          applyConfig = true
          break
        default:
          break
      }
      return s
    })()

    switch (frame.type) {
      case 'reply':
        // the late audio of an earlier reply says nothing of a message that waits since
        if (!isSpokenFollowUp(frame.message)) {
          this.clearThreadQueued(frame.message.thread_id)
          this.clearDerivedQueued(frame.message.thread_id)
        }
        // `push: false` (turn-push.ts): no push for this reply, its turn pushes once at its end; unread and the apps' banners are a reply's
        if (!frame.silent && frame.push !== false) {
          // `shell_opened` counts only for the bridge's own fixed notice: a system reply with exactly that text. A flag on anything else
          // (an agent's words, a plain system line) is ignored, so it can neither skip the quiet window nor hide a push from a device.
          const shell =
            frame.shell_opened &&
            frame.message.author === 'system' &&
            frame.message.format === 'plain' &&
            isShellOpenedText(frame.message.text ?? '')
              ? frame.shell_opened
              : null
          const template = shell
            ? 'shell_opened'
            : frame.sent_always_allowed
              ? 'sent_always_allowed'
              : frame.settings_changed
                ? 'settings_changed'
                : 'reply'
          const outcome = template === 'reply' ? asReplyOutcome(frame.outcome) : undefined
          this.notify(
            {
              template,
              thread_id: frame.message.thread_id,
              ...(shell ? { except_device: shell.device_id } : {}),
              // how the turn ended changes only a plain reply's words (push.ts `replyOutcome`)
              ...(outcome ? { outcome } : {}),
            },
            frame.message.text
              ? {
                  // a heartbeat digest carries outside text: the push says so first, so it cannot read as Talos itself
                  text: `${frame.message.heartbeat ? 'Heartbeat: ' : ''}${frame.message.format === 'plain' ? frame.message.text : markdownToPlain(linkWords(frame.message.text))}`,
                }
              : undefined,
          )
        }
        break
      case 'card.create':
        // a card can be Main's whole answer (an agent-proposed job): like a reply, it means the message was handled (#1809)
        this.clearThreadQueued(frame.card.thread_id)
        this.clearDerivedQueued(frame.card.thread_id)
        this.scheduleCardExpiry(frame.card.id, store.cardExpiresAt(frame.card.id) ?? Date.parse(frame.card.expires_at))
        // at once, after a moment for a card that waited out an outage, or never for one that is already over
        this.lateCards.onCard(frame.card, () =>
          this.notify(
            {
              template: 'needs_you',
              thread_id: frame.card.thread_id,
              card_id: frame.card.id,
              expires_at: frame.card.expires_at,
            },
            cardRich(frame.card),
          ),
        )
        break
      case 'config.sync':
        if (applyConfig) {
          this.setConfig(frame.config, sentConfig ?? frame.config)
          this.ephemeral.threadLists.keepOnly(new Set(frame.config.threads.map((t) => t.id)))
        }
        break
      case 'device.pinned':
        // a device the Mac already trusted is not a new one: the owner hears of it as any other sign-in
        if (frame.ok) this.notify({ template: frame.again ? 'sign_in' : 'device_pinned' })
        break
      default:
        break
    }
    this.fanOut(stamped)
    for (const send of after) send()
    return { seq: stamped.relay.seq, duplicate: false }
  },

  /**
   * The Mac refused an owner message this relay had already acked (an unknown thread, a signing time too
   * far off). The app dropped its copy at the ack and shows the row as sent, so the refusal is put where every device
   * reads it: the row's receipt becomes `not_delivered` (kept in message meta, so `ready` and history carry it) and one
   * system row in the same thread gives the Mac's reason. When that thread was deleted meanwhile, nobody can open it: the
   * row goes to the default thread and carries the owner's words. Once per message, however often the Mac repeats itself.
   * Returns false for any other frame.
   */
  failRefusedMessage(this: BridgeFramesCtx, frame: FrameOf<'error'>): boolean {
    if (!frame.ref) return false
    const store = this.d.store
    const ev = store.getEventByFrameId(frame.ref) as {
      type?: unknown
      client_msg_id?: unknown
      text?: unknown
      attachments?: unknown
      share_content?: unknown
      refs?: unknown
      _thread: string | null
    } | null
    // a Reply typed in a notification has a message row too; its final refusal keeps its own notice and push (forwardError)
    const native = ev?.type === NATIVE_ACT_TYPE
    if (ev?.type !== 'message' && !(native && frame.waiting)) return false
    if (ev?.type === 'message' && typeof ev.client_msg_id !== 'string') return false
    const msgId = ownerMessageId(this, String(ev?.type), ev as Record<string, unknown>)
    if (!msgId) return false
    // A message that only waits for its device to be paired is not refused: one note, its own key, so a real refusal later still counts
    const waiting = frame.waiting === true && frame.code === 'device_not_pinned'
    if (native && !waiting) return false
    const key = `${waiting ? 'wf' : 'rf'}:${msgId}`
    if (store.seen(key) !== undefined) return true
    const place = noteThread(ev._thread, this.threads(), this.cfg().default_thread)
    const why = waiting ? frame.message : refusedMessageNote(frame.code, frame.message)
    const now = this.d.clock.now()
    // the words to copy come with the final refusal: until then the message still arrives once its device is paired
    const messages = (place.gone && !waiting ? goneThreadNotes(why, ev) : [why]).map(
      (text, part): MessageT => ({
        id: refusedMessageNoteId(frame.id, part),
        thread_id: place.threadId,
        author: 'system',
        kind: 'text',
        text,
        format: 'plain',
        attachments: [],
        via: 'app',
        created_at: new Date(now + part).toISOString(),
      }),
    )
    const stamped = store.db.transaction(() => {
      if (!waiting) store.setReceipt(msgId, 'not_delivered', ev._thread ?? place.threadId)
      const rows = messages.map((message) =>
        this.stampForApps(mkFrame(this.d.clock, 'message.stored', { client_msg_id: message.id, message })),
      )
      store.remember(key, rows[0]?.relay.seq ?? 0)
      return rows
    })()
    if (!waiting) {
      this.clearQueuedTimer(msgId)
      this.fanOut(mkFrame(this.d.clock, 'receipt', { message_id: msgId, state: 'not_delivered' }))
    }
    for (const s of stamped) this.fanOut(s)
    return true
  },

  /** A notification Reply that waited for its phone to be paired and is refused after all: its row must not go on saying it waits. */
  failWaitingReply(this: BridgeFramesCtx, frame: FrameOf<'error'>): void {
    const store = this.d.store
    const ev = (frame.ref ? store.getEventByFrameId(frame.ref) : null) as Record<string, unknown> | null
    const msgId = ev?.type === NATIVE_ACT_TYPE ? ownerMessageId(this, NATIVE_ACT_TYPE, ev) : undefined
    if (!msgId || store.getMeta(msgId).receipt !== 'waiting') return
    store.setReceipt(msgId, 'not_delivered')
    this.fanOut(mkFrame(this.d.clock, 'receipt', { message_id: msgId, state: 'not_delivered' }))
  },

  /** error{ref} from the bridge -> the socket that sent `ref` (10 min), else a system message in the frame's thread. */
  forwardError(this: BridgeFramesCtx, frame: FrameOf<'error'>, raw: Record<string, unknown>): void {
    if (!frame.ref) return
    if (this.ephemeral.onError(frame.ref, raw)) return // a read's error: to the asker or nowhere, never stored
    if (this.term.onError(frame.ref, raw)) return // a terminal open's error: to the asker, never stored
    if (this.browser.onError(frame.ref, raw)) return // a browser open's, close's or input's error: likewise
    if (this.appRouter.onError(frame)) return // an app request's error: to the asker as a failed app.response
    // A history request's error (unsigned, forged, replayed): to the asker or nowhere, never stored as a system message.
    for (const h of this.historyReqs.values()) {
      if (h.frameId !== frame.ref) continue
      const asker = this.apps.get(h.socketId)
      if (asker?.authed) asker.conn.send(JSON.stringify(raw))
      return
    }
    // A history request whose route already expired (a slow Mac answering late): to nobody, never a thread message.
    if (this.historyFrameIds.has(frame.ref)) return
    const ref = this.refs.get(frame.ref)
    const a = ref && this.d.clock.now() - ref.at <= REF_TTL_MS ? this.apps.get(ref.socketId) : undefined
    // A read's refusal (media.fetch) is the asker's alone: it must never touch a stored frame that shares the id.
    if (ref?.volatile) {
      if (a?.authed) a.conn.send(JSON.stringify(raw))
      return
    }
    if (bridgeFrames.failRefusedMessage.call(this, frame)) {
      if (a?.authed) a.conn.send(JSON.stringify(raw)) // the sender's own app also hears the error, as it always has
      return
    }
    this.rollbackRejectedResolve(frame)
    bridgeFrames.failWaitingReply.call(this, frame)
    const wasNativeTap =
      (this.d.store.getEventByFrameId(frame.ref) as { type?: string } | null)?.type === NATIVE_ACT_TYPE
    if (a?.authed) return void a.conn.send(JSON.stringify(raw))
    // A schedule error is never stored or turned into a thread message: nobody asked for it any more.
    if (ref?.volatile || this.d.store.seen(`sf:${frame.ref}`) !== undefined) return
    // The Mac sends a refusal again when the link dropped before its consumed ack: one tap gets one notice and one push.
    if (this.d.store.seen(`ef:${frame.ref}`) !== undefined) return
    const ev = this.d.store.getEventByFrameId(frame.ref)
    const { threadId, gone } = noteThread(ref?.threadId ?? ev?._thread, this.threads(), this.cfg().default_thread)
    const why = `Your Mac did not accept an action. ${refusalWhy(frame.code, frame.message, 'Open Talos to check.')}`
    const reply = gone && wasNativeTap ? nativeReplyText((ev as { body?: unknown } | null)?.body) : undefined
    const message: MessageT = {
      id: newId('m'),
      thread_id: threadId,
      author: 'system',
      kind: 'text',
      // a reply typed in a notification is far below the size limit: always one row
      text: reply === undefined ? why : (goneThreadNotes(why, { text: reply })[0] ?? why),
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(this.d.clock.now()).toISOString(),
    }
    const store = this.d.store
    const stamped = store.db.transaction(() => {
      const notice = this.stampForApps(mkFrame(this.d.clock, 'message.stored', { client_msg_id: message.id, message }))
      store.remember(`ef:${frame.ref}`, notice.relay.seq)
      return notice
    })()
    this.fanOut(stamped)
    // The relay told the phone "ok" when it queued a notification tap. The Mac has now refused it, and the owner may be
    // away from the app: a row in the thread alone would leave them thinking it went through. Say so with a push.
    if (wasNativeTap) this.notify({ template: 'action_failed', thread_id: threadId })
  },
}

/** A card as the Mac sent it, less a `relay_expires_at` it had no business setting. */
function withoutRelayExpiry(card: CardT): CardT {
  const { relay_expires_at: _ignored, ...rest } = card
  return rest
}
