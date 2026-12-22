// Relay -> bridge frames. Processed strictly one at a time, in arrival order. Owner frames are verified on the RAW
// JSON first; anything that fails any check is dropped (an error to the relay, a `system` notice to the agent, never the
// content). Trust is decided here, by frame type and signature result.
import {
  classifyUnparsed,
  DeviceId,
  ErrorCode,
  type ErrorCodeT,
  FRAME_SETS,
  type Frame,
  looksSigned,
  newerInParsed,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { onAgentRecover, resendAgentRecover } from './agent-recover.ts'
import type { RunCli } from './card-cli.ts'
import type { CardExpiry } from './card-expiry.ts'
import { type BridgeContext, defaultThreadRef, postSystemNotice, threadRef } from './context.ts'
import type { Enrollment } from './enrollment.ts'
import { ackFrame, errorFrame } from './frames-out.ts'
import { MAX_FUTURE_MS } from './history-store.ts'
import { browserFrames } from './inbound-browser.ts'
import { cardsFrames } from './inbound-cards.ts'
import { configFrames } from './inbound-config.ts'
import { eventsFrames } from './inbound-events.ts'
import { backlogLanes, lanePlan, sessionLane } from './inbound-lanes.ts'
import { messagesFrames } from './inbound-messages.ts'
import { peerFrames } from './inbound-peer.ts'
import { readsFrames } from './inbound-reads.ts'
import { ReAsk } from './inbound-reask.ts'
import { runsFrames } from './inbound-runs.ts'
import { scheduleFrames } from './inbound-schedule.ts'
import { CLOCK_OFF_MESSAGE, clockOffMessage, type Item, type Of, type OwnerCheck } from './inbound-shared.ts'
import { termFrames } from './inbound-term.ts'
import { KeyedChain } from './keyed-chain.ts'
import { systemNotification } from './notify.ts'
import { say } from './owner-words.ts'
import { onPluginAddRequest, resendPluginAdd } from './plugins/request.ts'
import { onThreadSessionControl } from './router/controls.ts'
import { isStopping } from './stopping.ts'
import { LiveTransport } from './transport.ts'
import { onUndoRequest, resendUndoRequest } from './undo/request.ts'

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/
// Which frame types are consumable, owner-signed, read-only and so on is the protocol's FRAME_TABLE (frame-table.ts).
// "Consumed" for a session or thread control, an agent recover, an undo and a plugin add is "its result was recorded"
// (docs/CLAUDE-CODE.md C2.5, docs/OPTION-C.md); session.spawn is not handled yet and is not in the set.
const CONSUMABLE = FRAME_SETS.consumable
const SCHEDULE_OWNER = FRAME_SETS.scheduleOwner
const V2_READ = FRAME_SETS.v2Read
/**
 * Signed owner READS that are ephemeral: never queued, never acked, answered on the read queue. A failed one is refused
 * with the fixed error and its id is NOT remembered (docs/PROTOCOL.md "Signed history reads"): marking it would let
 * unsigned junk grow seen_ids for 8 days, and checking seen_ids before the signature would be a key-less seen-id oracle.
 * history.request and media.fetch are in it, and not in the owner set: their handlers differ.
 */
const EPHEMERAL_READ = FRAME_SETS.ephemeralRead
const OTHER_DURABLE = FRAME_SETS.deliveredOnly
/**
 * Frames the owner already believes went through when the Mac refuses them: the relay acked the message (the app shows
 * "sent"), or answered a card tap or a notification tap with "done". Their refusal is only final once the relay has it.
 */
const REFUSAL_MUST_ARRIVE = FRAME_SETS.mustHearNo
const MAX_AGE_MS = 8 * 24 * 3600_000
/** "Undo to here" is asked for and answered at once (the relay holds it 5 minutes): a request held longer is refused. */
const UNDO_REQUEST_MAX_AGE_MS = 10 * 60_000

export const BACKLOG_AFTER_MS = 15 * 60_000
/** Most frame types from a newer peer that one process announces; a peer can invent names without limit. */
const MAX_NEWER_NOTICES = 5
const NEWER_NOTICE = () =>
  say({
    mac: "The relay or your phone is newer than this Mac's Talos: it sent a newer kind of message that this Mac cannot read. Update Talos on this Mac to see everything.",
    linux:
      "The relay or your phone is newer than this computer's Talos: it sent a newer kind of message that this computer cannot read. Update Talos on this computer to see everything.",
  })
const SIG_NOTICE_LIMIT = 5
const SIG_NOTICE_WINDOW_MS = 10 * 60_000

export type InboundOptions = {
  settleMs?: number
  maxSettleMs?: number
  /** Tests only: what runs a card's commands in place of the real CLI (it would reach the relay's HTTP API). */
  runCli?: RunCli
}

export class Inbound {
  private queue: Promise<void> = Promise.resolve()
  /** Signature checks for schedule frames: a queue of its own, so a slow scheduler never delays a chat message (S3.1). */
  schedQueue: Promise<void> = Promise.resolve()
  /** Signed v2 reads (search, memory): their own queue, so a search never waits behind chat (docs/V2-FEATURES.md V1.3). */
  readQueue: Promise<void> = Promise.resolve()
  /** Signed MCP-app requests (MCP-APPS-SPEC M4.3): their own queue, so a slow app never delays chat. */
  appQueue: Promise<void> = Promise.resolve()
  /** Signed terminal-view frames (src/inbound-term.ts): their own queue, so a view never waits behind chat. */
  termQueue: Promise<void> = Promise.resolve()
  /** The browser panel's signed frames (src/inbound-browser.ts): their own queue, in arrival order. */
  browserQueue: Promise<void> = Promise.resolve()
  inflight = new Set<string>()
  /** Ids of peer frames held while peers-inbound.json could not be read, asked for again once it reads (inbound-peer.ts). */
  readonly heldPeerFrames = new Set<string>()
  /** True once the owner was told about the current spell of an unreadable peers-inbound.json. */
  peerListTold = false
  /** Consumable frames whose hand-over failed, asked for again by id (inbound-reask.ts). */
  readonly reAsk = new ReAsk({
    ctx: () => this.ctx,
    consumable: (type) => CONSUMABLE.has(type),
    held: (id) => this.heldPeerFrames.has(id),
    inflight: (id) => this.inflight.has(id),
  })
  /**
   * Ids of owner messages whose notification already reached the agent in this process, noted in the same synchronous step as
   * the hand-over (before any store write that can throw). If something after the hand-over fails, the frame stays unseen and
   * unconsumed so a crash replays it, but a replay in this process finds it here and is consumed, not handed over twice.
   * Nothing is marked seen before the hand-over, so a crash in between still replays the message: a duplicate, never a loss.
   */
  private readonly handedOver = new Map<string, readonly string[]>()

  /**
   * The ids of one hand-over (the frame id, and the message id the frame carries) are kept as a group: a hit on either one
   * marks the whole group seen again, and `done()` drops the group once the store has it, so the map holds only failed tails.
   */
  noteHandedOver(ids: string[]): void {
    const group = [...ids]
    for (const id of group) this.handedOver.set(id, group)
    while (this.handedOver.size > 1024) {
      const oldest = this.handedOver.keys().next().value
      if (oldest === undefined) break
      this.handedOver.delete(oldest)
    }
  }

  /** How many ids wait for the store to catch up (tests: zero after a clean hand-over). */
  get handedOverCount(): number {
    return this.handedOver.size
  }

  /** Seen in the store, or handed over in this process (then the marks the failed step missed are made again, best effort). */
  isSeen(id: string): boolean {
    if (this.ctx.store.hasSeen(id)) return true
    const group = this.handedOver.get(id)
    if (!group) return false
    try {
      const now = this.ctx.clock.now()
      for (const g of group) this.ctx.store.markSeen(g, now, 'ok')
      for (const g of group) this.handedOver.delete(g)
    } catch {
      // still not stored: the in-memory note keeps this process from handing it over again
    }
    return true
  }
  /** Per-session lanes for frames that must wait behind an owner message's undo point (inbound-lanes.ts). */
  private readonly lanes = new KeyedChain()
  private collecting: false | 'empty' | 'replay' = false
  private collected: Item[] = []
  /** Devices whose revocation could not be written on arrival (since the last `ready`): their later messages are refused. */
  private readonly unwrittenRevokes = new Set<string>()
  private settleTimer: unknown = null
  private maxTimer: unknown = null
  private sigNotices: number[] = []
  /** Frame types from a newer peer already announced to the owner in this process. */
  private readonly newerTold = new Set<string>()

  constructor(
    readonly ctx: BridgeContext,
    private readonly enroll: Enrollment,
    readonly expiry: CardExpiry,
    readonly opts: InboundOptions = {},
  ) {}

  /** An owner message found inside another frame (a notification Reply): on its session's lane, like any message. */
  queueOnLane(it: Item, thread: string, fn: () => Promise<void>): void {
    void this.lanes.run([sessionLane(this.ctx, thread)], () => this.guard(it, fn, [it]))
  }

  /** Resolves when everything queued so far has been processed, on the queue and on every lane (tests). */
  async idle(): Promise<void> {
    for (;;) {
      const q = this.queue
      await q
      await this.lanes.idle()
      if (q === this.queue) return
    }
  }

  // ---- entry points ------------------------------------------------------------------------------------------

  /** The `features` of the relay's last `ready` (a card's pairing code is run only when it lists card-code/1: card-code.ts). */
  relayFeatures: readonly string[] = []

  /** After `ready` the relay re-sends every unconsumed frame in one burst; collect it so old owner items batch. */
  onReady(features: readonly string[], serverSeq: number) {
    this.relayFeatures = features
    if (this.ctx.closing) return // stopping: nothing is collected, so nothing is taken up (stopping.ts)
    // A reconnect inside the previous burst's settle window: those items are acked `delivered` and held in `inflight`, so
    // the replay would skip them. Process them now instead of dropping them.
    this.flushCollected()
    this.collecting = serverSeq === 0 ? 'empty' : 'replay'
    this.collected = []
    this.unwrittenRevokes.clear()
    this.maxTimer = this.ctx.clock.setTimeout(() => this.flushCollected(), this.opts.maxSettleMs ?? 2000)
    this.armSettle()
  }

  /**
   * A relay frame that did not parse. Owner frames with a missing, malformed (a DER signature is longer than 86 chars) or
   * extra-field body are signature failures: nothing of them is delivered. Anything consumable is acked `consumed` after
   * the error, so it cannot sit in the relay's replay buffer.
   */
  onBadFrame(raw: Record<string, unknown> | undefined, message: string) {
    const { ctx } = this
    if (ctx.closing) return // stopping: not acked, not refused, so the relay keeps it for the next bridge (stopping.ts)
    const id = typeof raw?.id === 'string' && ULID.test(raw.id) ? raw.id : undefined
    const type = typeof raw?.type === 'string' ? raw.type : ''
    // history.request and media.fetch are signed owner reads too (they are not in OWNER_FRAME_TYPES: their handlers differ)
    const ownerFrame = FRAME_SETS.owner.has(type) || EPHEMERAL_READ.has(type)
    // Every refused frame is logged, newer or not, whatever the notice below decides.
    ctx.log.warn('relay frame did not parse', { id, type, message })
    // The credit and a viewer-gone are unsigned and ephemeral. An error naming one would be stored by the relay as a system message
    // (it has no route for them), so they are dropped here after the log line, and nothing is remembered for them.
    if (type === 'term.ack' || type === 'term.closed' || type === 'browser.ack' || type === 'browser.closed') return
    this.noteNewer(raw)
    if (!id) {
      ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), 'bad_frame', message))
      return
    }
    // A signed read that did not parse gets the one fixed refusal whether or not its id was ever used: only a valid
    // signature learns that, so the seen-id check below is skipped for it and nothing of it is remembered.
    const ephemeral = EPHEMERAL_READ.has(type)
    if (
      (type === 'history.request' || type === 'media.fetch') &&
      (typeof raw?.osig !== 'string' || typeof raw?.device_id !== 'string')
    )
      return this.refuseUnsigned(id, type)
    if (!ephemeral && ctx.store.hasSeen(id)) {
      const consumable = CONSUMABLE.has(type)
      if (!consumable && !OTHER_DURABLE.has(type)) return
      // a refusal that died with the socket is sent again before the ack, as for a frame that parses
      if (REFUSAL_MUST_ARRIVE.has(type) && !this.resendRefusal(id, type)) return
      this.ack(id, consumable ? 'consumed' : 'delivered') // already dealt with; let the relay forget it
      return
    }
    if (this.inflight.has(id)) return
    if (SCHEDULE_OWNER.has(type) && raw) return this.onBadScheduleFrame(raw, id, type, message)
    this.queue = this.queue
      .then(async () => {
        const item = { raw: raw ?? {}, frame: { type, id } as unknown as Frame, receivedAt: ctx.clock.now() } as Item
        if (ownerFrame) {
          const dev = DeviceId.safeParse(raw?.device_id)
          return this.ownerFailed(item, {
            ok: false,
            reason: 'unparseable_owner_frame',
            ...(dev.success ? { deviceId: dev.data } : {}),
          })
        }
        this.reject(item, 'bad_frame', message)
      })
      .catch((e) => ctx.log.error('bad frame handling failed', { error: (e as Error).message }))
  }

  /**
   * A frame from a newer relay or phone (a type this build lacks, or a known type with a value it lacks): tell the owner once
   * per type, in the Inbox thread like the problem reports (no agent wake-up, no new channel), at most `MAX_NEWER_NOTICES`
   * types a process. This decides ONLY that notice; the frame is refused and logged by the caller whatever it returns.
   * A signed or owner-originated frame never gets it: a refused one of those is a security matter with its own alarms. The
   * notice does not repeat the frame's type: that is the peer's text, and it is in the log for anyone who needs it.
   */
  private noteNewer(raw: Record<string, unknown> | undefined, why = classifyUnparsed(raw, 'relay_to_bridge')) {
    const { ctx } = this
    if (looksSigned(raw) || FRAME_SETS.owner.has(String(raw?.type))) return
    if (why.kind === 'broken' || this.newerTold.has(why.type) || this.newerTold.size >= MAX_NEWER_NOTICES) return
    this.newerTold.add(why.type)
    void postSystemNotice(ctx, NEWER_NOTICE(), {
      thread: ctx.config.thread('inbox') ? threadRef(ctx, 'inbox') : defaultThreadRef(ctx),
    }).catch((e) => ctx.log.warn('newer-peer notice not posted', { error: (e as Error).message }))
  }

  onFrame(raw: Record<string, unknown>, frame: Frame) {
    const { ctx } = this
    if (ctx.closing) return // stopping: not acked, not answered, not marked inflight, so the relay keeps it (stopping.ts)
    // Parsed, but with an error code this build does not list: handled below as 'internal' (protocol audit O5), and still
    // logged and noted like any part of a frame this build could not read, because it is the "update Talos" sign.
    const newer = newerInParsed(raw)
    if (newer.kind !== 'broken') {
      ctx.log.warn('relay frame did not parse', {
        id: frame.id,
        type: frame.type,
        message: 'an error code this build does not list; read as internal',
      })
      this.noteNewer(raw, newer)
    }
    if (SCHEDULE_OWNER.has(frame.type)) return this.onScheduleFrame({ raw, frame, receivedAt: ctx.clock.now() })
    if (V2_READ.has(frame.type)) return this.onReadFrame({ raw, frame, receivedAt: ctx.clock.now() })
    if (frame.type === 'history.request') return this.onHistoryFrame({ raw, frame, receivedAt: ctx.clock.now() })
    if (frame.type === 'media.fetch') return this.onMediaFetchFrame({ raw, frame, receivedAt: ctx.clock.now() })
    if (frame.type === 'app.request') return this.onAppFrame({ raw, frame, receivedAt: ctx.clock.now() })
    // the terminal view: signed open/resume/close are checked like any owner frame; the credit and a viewer-gone are not signed
    if (
      frame.type === 'term.open' ||
      frame.type === 'term.resume' ||
      frame.type === 'term.close' ||
      frame.type === 'term.input' ||
      frame.type === 'term.resize'
    )
      return termFrames.onTermFrame.call(this, { raw, frame, receivedAt: ctx.clock.now() })
    if (frame.type === 'term.ack') return ctx.term?.ack(frame.term_id, frame.upto)
    if (frame.type === 'term.closed') return ctx.term?.viewerGone(frame.term_id, frame.why)
    if (frame.type === 'browser.open' || frame.type === 'browser.close' || frame.type === 'browser.input')
      return browserFrames.onBrowserFrame.call(this, { raw, frame, receivedAt: ctx.clock.now() })
    if (frame.type === 'browser.ack') return ctx.browser?.ack(frame.view_id, frame.upto)
    if (frame.type === 'browser.closed') return ctx.browser?.viewerGone(frame.view_id)
    // A revoke must beat any read already waiting on the read queue: apply it on arrival, ahead of the main queue (which
    // can be blocked behind the agent). The queued handler below still posts the notice and acks; revoking twice is a no-op.
    // No seen-id skip: a redelivered old revoke can only hit the id it named, and a revoked id is a permanent tombstone
    // (devices.pin refuses it), so a device enrolled again always has a NEW id and is never touched.
    let revokeUnwritten = false
    if (frame.type === 'device.revoked') {
      try {
        ctx.devices.revoke(frame.device_id, new Date(ctx.clock.now()).toISOString())
      } catch (e) {
        revokeUnwritten = true
        this.unwrittenRevokes.add(frame.device_id)
        ctx.devices.markRevokeUnsaved(frame.device_id) // refused until written, across reconnects
        ctx.log.error('early device revoke failed', { error: (e as Error).message })
      }
      // ending a view needs no disk write: its terminal and browser views end with the device, written or not
      ctx.term?.endDevice(frame.device_id)
      ctx.browser?.endDevice(frame.device_id)
    }
    switch (frame.type) {
      case 'ack':
        return // handled by the transport
      case 'error':
        ctx.log.warn('relay reported an error', { code: frame.code, ref: frame.ref })
        // an error{ref} for a durable frame we sent means the relay will never accept it: drop the outbox row, fail the tool
        if (frame.ref && ctx.transport instanceof LiveTransport)
          ctx.transport.onError(frame.ref, frame.code, frame.message)
        return
    }
    const consumable = CONSUMABLE.has(frame.type)
    if (consumable || OTHER_DURABLE.has(frame.type)) {
      if (this.isSeen(frame.id)) {
        this.reAsk.settle(frame.id)
        if (frame.type === 'session.control' || frame.type === 'thread.session.control')
          ctx.session.resend(frame.control_id) // the stored result, not a second run
        if (frame.type === 'agent.recover') resendAgentRecover(ctx, frame.control_id)
        if (frame.type === 'undo.request') resendUndoRequest(ctx, frame.control_id)
        if (frame.type === 'plugin.add.request') resendPluginAdd(ctx, frame.control_id)
        // not sent: no ack, so the relay replays it again
        if (REFUSAL_MUST_ARRIVE.has(frame.type) && !this.resendRefusal(frame.id, frame.type)) return
        this.ack(frame.id, consumable ? 'consumed' : 'delivered')
        return
      }
      if (this.inflight.has(frame.id)) {
        // still being worked on: a consumable can be acked `delivered` (the relay keeps it until `consumed`); a
        // config.patch / device.* is acked once, by done(), after it has been applied
        if (consumable) this.ack(frame.id, 'delivered')
        return
      }
      this.inflight.add(frame.id)
      // `delivered` makes the relay forget config.patch / device.enrolled / device.revoked, so those are acked only after
      // processing (done()): a crash in between leaves them in the relay's buffer and they are replayed
      if (consumable) this.ack(frame.id, 'delivered')
    }
    const item: Item = { raw, frame, receivedAt: ctx.clock.now() }
    // Set either way: a frame that came before the revoke keeps its place (verifyOwner reads this flag, not the set)
    item.afterRevoke =
      typeof raw.device_id === 'string' &&
      (this.unwrittenRevokes.has(raw.device_id) || ctx.devices.isRevokeUnsaved(raw.device_id))
    // A delivered-only frame (config.patch, device.*) keeps its place behind anything already held: run now, it would
    // jump ahead of a message the owner sent first. A revoke was already applied above, on arrival; one that could not be
    // written is not held, because its handler is the retry and signed reads are answered until it is written.
    if (this.collecting && (consumable || (this.collected.length && !revokeUnwritten))) {
      // A lone fresh message on a relay with no history has no backlog to wait for.
      const firstChat =
        this.collecting === 'empty' && !this.collected.length && frame.type === 'message' && !this.isStale(item)
      this.collected.push(item)
      this.armSettle(firstChat ? 0 : undefined)
      return
    }
    this.enqueue([item], false)
  }

  // ---- schedule frames (docs/SCHEDULES.md S2.2) -----------------------------------------------------------------

  // ---- signed v2 reads (docs/V2-FEATURES.md V1.3) ------------------------------------------------------------------

  /** Resolves when every queued read has been answered (tests). */
  readsIdle(): Promise<void> {
    return this.readQueue
  }

  /** Resolves when every queued app request has been handled (tests). */
  appsIdle(): Promise<void> {
    return this.appQueue
  }

  // ---- batching ----------------------------------------------------------------------------------------------

  private armSettle(defaultMs = 250) {
    const ms = this.opts.settleMs ?? defaultMs
    if (ms === 0) return this.flushCollected()
    if (this.settleTimer) this.ctx.clock.clearTimeout(this.settleTimer)
    this.settleTimer = this.ctx.clock.setTimeout(() => this.flushCollected(), ms)
  }

  private flushCollected() {
    if (!this.collecting) return
    this.collecting = false
    if (this.settleTimer) this.ctx.clock.clearTimeout(this.settleTimer)
    if (this.maxTimer) this.ctx.clock.clearTimeout(this.maxTimer)
    this.settleTimer = this.maxTimer = null
    const items = this.collected
    this.collected = []
    if (items.length) this.enqueue(items, true)
  }

  private enqueue(items: Item[], fromReplay: boolean) {
    this.queue = this.queue
      .then(() => this.processBatch(items, fromReplay))
      .catch((e) => this.ctx.log.error('inbound batch failed', { error: (e as Error).message }))
  }

  private async processBatch(items: Item[], fromReplay: boolean) {
    if (this.ctx.closing) return this.letGo(items) // a settle timer or the queue got here after stop began
    const backlog = new Set<Item>()
    const dupes = new Set<Item>() // a second copy, under a fresh frame id, of a message already in the backlog
    if (fromReplay) {
      // the owner messages already in this backlog: the same message replayed under a fresh frame id is one message, so its
      // second copy is left to the one-by-one path below, which finds it seen and consumes it without a second note
      const inBacklog = new Set<string>()
      for (const it of items) {
        if (it.frame.type !== 'message') continue
        it.owner = await this.verifyOwner(it)
        const msgId = (it.frame as Of<'message'>).client_msg_id
        // A Run is never folded into a backlog note: that note gets a fresh time, and a Run is judged on its own age.
        if (
          it.owner.ok &&
          (it.frame as Of<'message'>).intent !== 'run' &&
          this.isStale(it) &&
          !this.isSeen(msgId) &&
          !inBacklog.has(msgId)
        ) {
          inBacklog.add(msgId)
          backlog.add(it)
        } else if (inBacklog.has(msgId)) dupes.add(it)
      }
    }
    // The relay's order is the order the agent is told in. Stale owner messages are folded into one backlog note, but only a run
    // of them that sit next to each other: a card decision or any other frame between two of them ends the run, so the note
    // never carries a message past a decision the owner made before it. A run waits on its sessions' lanes like any message, and
    // the queue waits for it: up to the 5 s undo hold per backlog part, plus lane work still running from before. A replay with
    // a backlog only comes on a reconnect.
    let run: Item[] = []
    // Frames inside a run that do not split it (an integration event, a share, a second copy of a message): told after the run, in order
    let later: Item[] = []
    const endRun = async () => {
      const part = run
      const rest = later
      run = []
      later = []
      if (part.length >= 2)
        await this.lanes.run(backlogLanes(this.ctx, part), () =>
          this.guard(part[0] as Item, () => this.handleBacklog(part), part),
        )
      else for (const it of part) await this.processInOrder(it) // a lone stale message is told as itself, as before
      for (const it of rest) await this.processInOrder(it)
    }
    for (const it of items) {
      if (backlog.has(it)) {
        run.push(it)
        continue
      }
      if (run.length && !this.splitsRun(it, dupes)) {
        later.push(it)
        continue
      }
      await endRun()
      await this.processInOrder(it)
    }
    await endRun()
  }

  /**
   * Whether this frame ends a run of backlog messages: the ones the agent must hear in the order the owner acted in. That is an
   * owner decision or control (FRAME_TABLE `signed: 'owner'` among the consumables: card.resolve, session.control,
   * thread.session.control, agent.recover, undo.request, plugin.add.request, and a message that is not a second copy), a
   * notification tap (native.act) and a settings or device frame (config.patch, device.*). Integration frames (hook.event,
   * hook.digest, share.item, problem.item, peer.message) and a second copy of a message (it only finds the first one
   * seen) do not.
   */
  private splitsRun(it: Item, dupes: Set<Item>): boolean {
    const type = it.frame.type
    if (type === 'native.act' || OTHER_DURABLE.has(type)) return true
    if (!FRAME_SETS.owner.has(type) || !CONSUMABLE.has(type)) return false
    if (type !== 'message') return true
    // a Run is judged on its own age and never folded into a note: it is told after the run it sits in, as it always was
    if ((it.frame as Of<'message'>).intent === 'run') return false
    // a message whose signature or device does not check out is refused, not told: it ends nothing
    return it.owner?.ok === true && !dupes.has(it) && !this.isSeen((it.frame as Of<'message'>).client_msg_id)
  }

  private async processInOrder(it: Item) {
    // the lane plan reads the card ledger: a row it cannot read is this frame's failure, not the rest of the replay's
    let plan: ReturnType<typeof lanePlan> | undefined
    let planned = false
    // a second undo while one restores is answered ahead of the lane (below). The lookup can fail (a busy database): then it
    // is no refusal, and the request goes the ordinary way
    let refuse = false
    await this.guard(it, async () => {
      plan = lanePlan(this.ctx, it)
      planned = true
      if (plan && plan !== 'barrier' && it.frame.type === 'undo.request') {
        try {
          refuse = this.ctx.undoCards?.undoRunningFor(it.frame.message_id) === true
        } catch (e) {
          this.ctx.log.warn('undo running check failed', { error: (e as Error).message })
        }
      }
    }, [it])
    if (!planned) return
    const job = () => this.guard(it, () => this.processOne(it), [it])
    if (plan === 'barrier') {
      await this.lanes.idle()
      await job()
    } else if (plan && refuse) {
      // a second tap while a restore runs: it would sit on the thread's lane until that restore ended, and then ask for another.
      // Answered now instead, but only a refusal is answered here: if the restore ended while the owner check ran, the handler
      // hands the frame back and it takes its place on the lane, behind what is queued there
      it.refuseOnly = true
      await job()
      if (it.requeued) {
        it.refuseOnly = false
        it.requeued = false
        void this.lanes.run(plan.keys, job)
      }
    } else if (plan) {
      const keys = plan.anyBusy ? [...new Set([...plan.keys, ...this.lanes.busyKeys()])] : plan.keys
      if (plan.always || keys.some((k) => this.lanes.busy(k))) void this.lanes.run(keys, job)
      else await job()
    } else await job()
  }

  /** One bad frame must not stop the queue; it stays unconsumed and the relay re-sends it on the next hello. */
  private async guard(_first: Item, fn: () => Promise<void>, all: Item[]) {
    if (this.ctx.closing) return this.letGo(all) // a lane or the queue reached it after stop began: not started
    try {
      await fn()
    } catch (e) {
      if (isStopping(e)) return this.letGo(all) // given up on purpose: still unconsumed, and the relay replays it
      if (this.ctx.store.closed) {
        // finished after stop closed the store: nothing was marked or acked, so the relay replays it (stopping.ts)
        this.ctx.log.info('a hand-over finished after the store closed; the relay replays it', {
          type: _first.frame.type,
        })
        return this.letGo(all)
      }
      this.ctx.log.error('frame processing failed', {
        type: _first.frame.type,
        id: _first.frame.id,
        error: (e as Error).message,
      })
      for (const it of all) this.inflight.delete(it.frame.id)
      this.reAsk.ask(all)
    }
  }

  /** Items a stopping bridge will not start: they were only acked `delivered`, so the relay still holds them for the next bridge. */
  private letGo(items: Item[]): void {
    for (const it of items) this.inflight.delete(it.frame.id)
  }

  receivedAtOf(it: Item): number {
    const r = (it.raw.relay as { received_at?: string } | undefined)?.received_at
    const t = r ? Date.parse(r) : Date.parse(it.frame.ts)
    return Number.isFinite(t) ? t : it.receivedAt
  }
  private isStale(it: Item): boolean {
    return this.ctx.clock.now() - this.receivedAtOf(it) > BACKLOG_AFTER_MS
  }

  // ---- acks and rejections ------------------------------------------------------------------------------------

  private ack(ref: string, stage: 'delivered' | 'consumed') {
    this.ctx.transport.sendEphemeral(ackFrame(this.ctx.clock.now(), ref, stage))
  }

  fire(frame: Frame) {
    this.ctx.transport
      .sendDurable(frame)
      .catch((e) => this.ctx.log.warn('durable send failed', { type: frame.type, error: (e as Error).message }))
  }

  /** Seen + consumed. Marking happens only after the notification went out, so a crash before it replays the frame. */
  done(it: Item, extraIds: string[] = [], outcome = 'ok') {
    const { ctx } = this
    if (ctx.store.closed) return // a stop closed the store under this hand-over: not marked, not acked, so the relay replays it
    const now = ctx.clock.now()
    ctx.store.markSeen(it.frame.id, now, outcome)
    for (const id of extraIds) ctx.store.markSeen(id, now, outcome)
    // the store has them now: only a hand-over whose store write failed stays in the in-memory note
    this.handedOver.delete(it.frame.id)
    for (const id of extraIds) this.handedOver.delete(id)
    this.inflight.delete(it.frame.id)
    this.reAsk.settle(it.frame.id)
    if (CONSUMABLE.has(it.frame.type)) this.ack(it.frame.id, 'consumed')
    else if (OTHER_DURABLE.has(it.frame.type)) this.ack(it.frame.id, 'delivered')
  }

  /**
   * A replayed card tap, notification tap or message this Mac already refused. A send only says the frame was handed to
   * the socket: the first refusal, and the `consumed` after it, may have died with that socket (the relay replaying the
   * frame is the sign), while the relay told the phone "done" or the app shows "sent". So the stored outcome is sent
   * again; the relay turns it into the failed-tap push, or into the message's failed row, once however often it hears it.
   * Returns false when the refusal could not be sent now; the caller then does not ack and the relay replays once more.
   */
  private resendRefusal(id: string, type: string): boolean {
    const { ctx } = this
    const outcome = ctx.store.seenOutcome(id)
    if (!outcome?.startsWith('rejected:')) return true
    const parsed = ErrorCode.safeParse(outcome.slice('rejected:'.length))
    const code = parsed.success ? parsed.data : 'internal'
    // only the code was kept, so the words are rebuilt from it
    const words =
      type === 'native.act' || type === 'card.resolve'
        ? 'That tap did not go through. Open Talos to check.' // the code does not say whose clock was off, or that none was
        : code === 'stale'
          ? CLOCK_OFF_MESSAGE
          : say({
              mac: 'Your Mac refused it when it first arrived.',
              linux: 'Your computer refused it when it first arrived.',
            })
    return ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), code, words, id))
  }

  /** error{ref, code} to the relay, then consumed, so the frame does not sit in the replay buffer for a week. */
  reject(...args: Parameters<Inbound['tryReject']>): void {
    this.tryReject(...args)
  }

  /** `reject`, saying whether it settled: false when the refusal could not be sent and the relay will replay the frame. */
  tryReject(
    it: Item,
    code: ErrorCodeT,
    message: string,
    extraIds: string[] = [],
    fields?: Array<{ path: string; message: string }>,
  ): boolean {
    const sent = this.ctx.transport.sendEphemeral(errorFrame(this.ctx.clock.now(), code, message, it.frame.id, fields))
    if (!sent && REFUSAL_MUST_ARRIVE.has(it.frame.type)) {
      // The relay told the phone "done" when it queued this tap, or acked this message and the app shows it as sent, so
      // the refusal must not be lost with the socket. Do not mark the id seen and do not say `consumed`: the relay keeps
      // the frame and sends it again on the next hello, and the refusal is decided again and sent then.
      this.ctx.log.warn('refusal not sent; the relay will replay the frame', {
        type: it.frame.type,
        id: it.frame.id,
        code,
      })
      this.inflight.delete(it.frame.id)
      return false
    }
    this.done(it, extraIds, `rejected:${code}`)
    return true
  }

  // ---- owner frames --------------------------------------------------------------------------------------------

  /**
   * Pinned device, signature over the RAW JSON (never a zod-parsed copy), `ts` within now+2 min / now-8 days. The
   * duplicate-id check happened on receipt; `client_msg_id` replays are caught by the caller.
   */
  async verifyOwner(it: Item, maxAgeMs = MAX_AGE_MS, devices = this.ctx.devices): Promise<OwnerCheck> {
    const { ctx } = this
    const rawDevice = it.raw.device_id
    const parsed = DeviceId.safeParse(rawDevice)
    if (!parsed.success) return { ok: false, reason: 'bad_device_id' }
    const deviceId = parsed.data
    // Revoked, but the write failed, so devices.json still pins it. A frame that came after that revoke is refused, whatever
    // its type. One that never passed through onFrame's item (a term, browser or read frame) has no flag, and pinnedKey
    // itself refuses a device whose revoke is unsaved. A frame flagged false came before the revoke and keeps its place.
    if (it.afterRevoke) return { ok: false, reason: 'device_revoked', deviceId }
    const jwk = it.afterRevoke === false ? devices.pinnedKeyOnDisk(deviceId) : devices.pinnedKey(deviceId)
    if (!jwk)
      return {
        ok: false,
        reason:
          devices.isRevoked(deviceId) || devices.isRevokeUnsaved(deviceId) ? 'device_revoked' : 'device_not_pinned',
        deviceId,
      }
    if (!(await verifyOwnerFrame(it.raw, jwk))) return { ok: false, reason: 'bad_signature', deviceId }
    const ts = Date.parse(it.frame.ts)
    const now = ctx.clock.now()
    if (!Number.isFinite(ts) || ts > now + MAX_FUTURE_MS || ts < now - maxAgeMs)
      return { ok: false, reason: 'stale_ts', deviceId }
    return { ok: true, deviceId }
  }

  /** The local window awaits the actual handover. Use the same lane, replay ledger and shutdown drain as relay delivery. */
  async localMessage(
    raw: Record<string, unknown>,
    frame: Extract<Frame, { type: 'message' }>,
    devices: BridgeContext['devices'],
  ) {
    let status = 503
    await this.lanes.run([sessionLane(this.ctx, frame.thread_id)], async () => {
      if (this.ctx.closing || this.ctx.env.relayUrl) return
      const it: Item = { raw, frame, receivedAt: this.ctx.clock.now() }
      it.owner = await this.verifyOwner(it, MAX_AGE_MS, devices)
      if (!it.owner.ok) {
        status = 403
        return
      }
      if (!this.isSeen(frame.id)) await this.onMessage(it, frame)
      status = 204
    })
    return status
  }

  async ownerFailed(it: Item, why: Extract<OwnerCheck, { ok: false }>): Promise<void> {
    const { ctx } = this
    ctx.log.security('owner frame dropped', {
      type: it.frame.type,
      id: it.frame.id,
      reason: why.reason,
      device_id: why.deviceId,
    })
    // The signature held but `ts` is outside the window: a phone clock that is off (or a relay replaying an old frame,
    // refused all the same). Say so plainly, and raise no forged-signature alarm to the agent or the owner.
    // An ephemeral read that failed is answered and forgotten: nothing lands in seen_ids (a relay or a stolen session
    // could otherwise grow it by 30 junk frames a second for 8 days, each costing a signature check).
    // true when the refusal is settled (sent, or an ephemeral read forgotten); false when it was held back for the relay's replay
    const refuse = (code: ErrorCodeT, message: string): boolean => {
      if (!EPHEMERAL_READ.has(it.frame.type)) return this.tryReject(it, code, message)
      ctx.transport.sendEphemeral(errorFrame(ctx.clock.now(), code, message, it.frame.id))
      this.inflight.delete(it.frame.id)
      return true
    }
    if (why.reason === 'stale_ts') {
      const stamp = Date.parse((it.raw.relay as { received_at?: string } | undefined)?.received_at ?? '')
      refuse('stale', clockOffMessage(Date.parse(it.frame.ts), ctx.clock.now(), stamp))
      return
    }
    // A refusal the socket could not carry is replayed by the relay and decided again then. The agent is told on that pass
    // only, so a replayed frame never makes a second notice.
    if (!refuse('sig_invalid', 'signature check failed')) return
    const now = ctx.clock.now()
    this.sigNotices = this.sigNotices.filter((t) => now - t < SIG_NOTICE_WINDOW_MS)
    if (this.sigNotices.length >= SIG_NOTICE_LIMIT) return // a flood of forged frames must not flood the agent either
    this.sigNotices.push(now)
    const id = why.deviceId ?? 'unknown'
    await ctx.emit(
      systemNotification({
        thread: defaultThreadRef(ctx),
        text: `A message from device ${id} failed its signature check and was dropped.`,
        ts: new Date(now).toISOString(),
        id: it.frame.id,
      }),
    )
  }

  // ---- dispatch --------------------------------------------------------------------------------------------------

  private async processOne(it: Item) {
    const f = it.frame
    switch (f.type) {
      case 'message':
      case 'card.resolve':
      case 'session.control':
      case 'thread.session.control':
      case 'agent.recover':
      case 'undo.request':
      case 'plugin.add.request':
      case 'config.patch': {
        const owner =
          it.owner ?? (await this.verifyOwner(it, f.type === 'undo.request' ? UNDO_REQUEST_MAX_AGE_MS : MAX_AGE_MS))
        if (!owner.ok) return this.ownerFailed(it, owner)
        // the owner check is carried on the item to onMessage, which notes his device once (inbound-messages.ts)
        if (f.type === 'message') it.owner = owner
        if (f.type === 'thread.session.control') return onThreadSessionControl(this.ctx, f, () => this.done(it))
        if (f.type === 'agent.recover') return onAgentRecover(this.ctx, f, it.raw, it.receivedAt, () => this.done(it))
        if (f.type === 'undo.request')
          return onUndoRequest(
            this.ctx,
            f,
            () => this.done(it),
            it.refuseOnly
              ? {
                  requeue: () => {
                    it.requeued = true
                  },
                }
              : undefined,
          )
        if (f.type === 'plugin.add.request') return onPluginAddRequest(this.ctx, f, () => this.done(it))
        if (f.type === 'message') return this.onMessage(it, f)
        if (f.type === 'card.resolve') return this.onCardResolve(it, f)
        if (f.type === 'session.control') return this.ctx.session.onControl(f, () => this.done(it), it.raw)
        return this.onConfigPatch(it, f)
      }
      case 'native.act':
        return this.onNativeAct(it, f)
      case 'hook.event':
        return this.onHookEvent(it, f)
      case 'hook.digest':
        return this.onHookDigest(it, f)
      case 'share.item':
        return this.onShareItem(it, f)
      case 'problem.item':
        return this.onProblemItem(it, f)
      case 'peer.message':
        return this.onPeerMessage(it, f)
      case 'device.enrolled':
        await this.enroll.onEnrolled(f)
        return this.done(it)
      case 'device.revoked':
        await this.enroll.onRevoked(f)
        return this.done(it)
      default:
        this.ctx.log.warn('unhandled relay frame', { type: f.type })
    }
  }

  // ---- native actions (Reply / Approve from a notification) ---------------------------------------------------------

  // ---- messages --------------------------------------------------------------------------------------------------

  // ---- cards -----------------------------------------------------------------------------------------------------

  // ---- hooks ------------------------------------------------------------------------------------------------

  // ---- frame families ------------------------------------------------------------------------------------------
  // The handlers live in inbound-*.ts, one file per family. Each method here forwards to its handler with the same arguments.

  private onScheduleFrame(...args: Parameters<typeof scheduleFrames.onScheduleFrame>) {
    return scheduleFrames.onScheduleFrame.apply(this, args)
  }

  private onBadScheduleFrame(...args: Parameters<typeof scheduleFrames.onBadScheduleFrame>) {
    return scheduleFrames.onBadScheduleFrame.apply(this, args)
  }

  private onReadFrame(...args: Parameters<typeof readsFrames.onReadFrame>) {
    return readsFrames.onReadFrame.apply(this, args)
  }

  private onHistoryFrame(...args: Parameters<typeof readsFrames.onHistoryFrame>) {
    return readsFrames.onHistoryFrame.apply(this, args)
  }

  refuseUnsigned(...args: Parameters<typeof readsFrames.refuseUnsigned>) {
    return readsFrames.refuseUnsigned.apply(this, args)
  }

  private onMediaFetchFrame(...args: Parameters<typeof readsFrames.onMediaFetchFrame>) {
    return readsFrames.onMediaFetchFrame.apply(this, args)
  }

  private onAppFrame(...args: Parameters<typeof readsFrames.onAppFrame>) {
    return readsFrames.onAppFrame.apply(this, args)
  }

  refuseReplay(...args: Parameters<typeof readsFrames.refuseReplay>) {
    return readsFrames.refuseReplay.apply(this, args)
  }

  answerRead(...args: Parameters<typeof readsFrames.answerRead>) {
    return readsFrames.answerRead.apply(this, args)
  }

  onHistoryRequest(...args: Parameters<typeof readsFrames.onHistoryRequest>) {
    return readsFrames.onHistoryRequest.apply(this, args)
  }

  onMediaFetch(...args: Parameters<typeof readsFrames.onMediaFetch>) {
    return readsFrames.onMediaFetch.apply(this, args)
  }

  fetchAttachments(...args: Parameters<typeof messagesFrames.fetchAttachments>) {
    return messagesFrames.fetchAttachments.apply(this, args)
  }

  record(...args: Parameters<typeof messagesFrames.record>) {
    return messagesFrames.record.apply(this, args)
  }

  seq(...args: Parameters<typeof messagesFrames.seq>) {
    return messagesFrames.seq.apply(this, args)
  }

  messageExtras(...args: Parameters<typeof messagesFrames.messageExtras>) {
    return messagesFrames.messageExtras.apply(this, args)
  }

  messageRow(...args: Parameters<typeof messagesFrames.messageRow>) {
    return messagesFrames.messageRow.apply(this, args)
  }

  onMessage(...args: Parameters<typeof messagesFrames.onMessage>) {
    return messagesFrames.onMessage.apply(this, args)
  }

  afterOwnerNotify(...args: Parameters<typeof messagesFrames.afterOwnerNotify>) {
    return messagesFrames.afterOwnerNotify.apply(this, args)
  }
  afterHandOver(...args: Parameters<typeof messagesFrames.afterHandOver>) {
    return messagesFrames.afterHandOver.apply(this, args)
  }
  replyContext(...args: Parameters<typeof messagesFrames.replyContext>) {
    return messagesFrames.replyContext.apply(this, args)
  }

  private handleBacklog(...args: Parameters<typeof messagesFrames.handleBacklog>) {
    return messagesFrames.handleBacklog.apply(this, args)
  }

  onRun(...args: Parameters<typeof runsFrames.onRun>) {
    return runsFrames.onRun.apply(this, args)
  }

  private onNativeAct(...args: Parameters<typeof cardsFrames.onNativeAct>) {
    return cardsFrames.onNativeAct.apply(this, args)
  }

  onCardResolve(...args: Parameters<typeof cardsFrames.onCardResolve>) {
    return cardsFrames.onCardResolve.apply(this, args)
  }

  applyCliCard(...args: Parameters<typeof cardsFrames.applyCliCard>) {
    return cardsFrames.applyCliCard.apply(this, args)
  }
  tellAgent(...args: Parameters<typeof cardsFrames.tellAgent>) {
    return cardsFrames.tellAgent.apply(this, args)
  }

  endUndelivered(...args: Parameters<typeof cardsFrames.endUndelivered>) {
    return cardsFrames.endUndelivered.apply(this, args)
  }

  cardNotDelivered(...args: Parameters<typeof cardsFrames.cardNotDelivered>) {
    return cardsFrames.cardNotDelivered.apply(this, args)
  }

  sweepInterrupted(...args: Parameters<typeof cardsFrames.sweepInterrupted>) {
    return cardsFrames.sweepInterrupted.apply(this, args)
  }

  closeDecided(...args: Parameters<typeof cardsFrames.closeDecided>) {
    return cardsFrames.closeDecided.apply(this, args)
  }

  private onConfigPatch(...args: Parameters<typeof configFrames.onConfigPatch>) {
    return configFrames.onConfigPatch.apply(this, args)
  }

  private onShareItem(...args: Parameters<typeof eventsFrames.onShareItem>) {
    return eventsFrames.onShareItem.apply(this, args)
  }

  private onProblemItem(...args: Parameters<typeof eventsFrames.onProblemItem>) {
    return eventsFrames.onProblemItem.apply(this, args)
  }

  private onPeerMessage(...args: Parameters<typeof peerFrames.onPeerMessage>) {
    return peerFrames.onPeerMessage.apply(this, args)
  }

  private onHookEvent(...args: Parameters<typeof eventsFrames.onHookEvent>) {
    return eventsFrames.onHookEvent.apply(this, args)
  }

  private onHookDigest(...args: Parameters<typeof eventsFrames.onHookDigest>) {
    return eventsFrames.onHookDigest.apply(this, args)
  }
}
