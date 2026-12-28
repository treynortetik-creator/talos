// Card decisions: a tap in the app, a tap on a notification, and putting a card back when the Mac refuses it.
// Handlers of the Hub class (hub.ts), which forwards to them. Dispatch and the first trust checks (session, pairing,
// schema) are in hub-app-conn.ts and hub-app-frames.ts; some handlers here run their own device, seen-id, step-up
// or card-state checks, so read both when auditing trust.
import {
  type ActBodyT,
  type ActDeviceCertT,
  actCertAppOnly,
  type CardT,
  CLI_FIELD_KEY,
  cardNotice,
  dialogAnswersFit,
  dialogOf,
  type FrameOf,
  type MessageT,
  NATIVE_ACT_DEVICE_FEATURE,
  NATIVE_ACT_FEATURE,
  type NativeActWireT,
  nativeReplyMessageId,
  noticeSubtitle,
  ownValue,
  sha256Hex,
  shownHash,
} from '@talos-app/protocol'
import { approvedCard, decidedAgainSince, decidedCard } from './card-decisions.ts'
import { checkResolve } from './cards.ts'
import { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import type { BridgeFeatures } from './features.ts'
import type { AppConn, Hub, HubDeps } from './hub.ts'
import { errName } from './hub-helpers.ts'
import type { StoredFrame } from './store.ts'
import { DAY_MS, longTimeout, mkFrame } from './util.ts'

/** What the cards handlers use of Hub, and nothing else. Hub builds it in its constructor. */
export type CardsCtx = {
  d: HubDeps
  bridgeFeatures: BridgeFeatures
  ownerDeviceOk(a: AppConn, deviceId: string, frameId: string): boolean
  acceptOwner(
    a: AppConn,
    frame: { id: string; type: string },
    raw: Record<string, unknown>,
    threadId: string | null,
    extraKeys?: string[],
    alsoWrite?: () => void,
  ): StoredFrame | null
  appError(a: AppConn, code: string, message: string, ref?: unknown): void
  sendApp(a: AppConn, frame: Record<string, unknown>): void
  clearNeedsYou(threadId: string): void
  cardAnswered(card: Pick<CardT, 'thread_id' | 'kind'>): void
  cardJudged(cardId: string, notTaken?: boolean, deferred?: Array<() => void>): void
  fanOut(frame: Record<string, unknown>, onlyDeviceId?: string, except?: string): void
  stampForApps(frame: Record<string, unknown>): StoredFrame
  enqueueRow(stamped: StoredFrame, ttlMs: number): void
  afterEnqueue(stamped: StoredFrame): void
  cardTimers: Map<string, unknown>
  isStopped(): boolean
  expireCard(card: CardT): void
  agentConfig(): ReturnType<Hub['agentConfig']>
  nativeApproveCard(body: unknown): string | undefined
  putCardBackToPending(cardId: string, reason: string, deferred?: Array<() => void>): void
}

/** Refusals of a card.resolve that mean the card is closed on the Mac. Every other refusal reopens the card here. */
export const CARD_CLOSED_ON_MAC: readonly string[] = ['card_not_pending', 'card_expired', 'permission_closed']

/** A failed expiry is tried again after 1, 2, 4... minutes, then every 15. */
const EXPIRY_RETRY_MS = 60_000
const EXPIRY_RETRY_MAX_MS = 15 * 60_000

export const cardsFrames = {
  /**
   * Arms the timer that expires a pending card when its time comes. A throw in a timer ends the process, and at the next start
   * the overdue card's timer would fire at once and end it again. So an expiry that fails (a full disk, a card row that no
   * longer opens) is logged and tried again later; `failed` counts those.
   */
  scheduleCardExpiry(this: CardsCtx, cardId: string, expiresAt: number, failed = 0): void {
    if (this.isStopped()) return // a card handled while the sockets drain: stop() has cleared the timers, nothing would clear this one
    const prev = this.cardTimers.get(cardId)
    if (prev) this.d.clock.clearTimeout(prev)
    longTimeout(
      this.d.clock,
      () => {
        this.cardTimers.delete(cardId)
        try {
          const card = this.d.store.getCard(cardId)
          if (card?.state === 'pending') this.expireCard(card)
        } catch (e) {
          this.d.log.error({ err: errName(e), failed: failed + 1 }, 'card expiry failed; will try again')
          const wait = Math.min(EXPIRY_RETRY_MS * 2 ** failed, EXPIRY_RETRY_MAX_MS)
          cardsFrames.scheduleCardExpiry.call(this, cardId, this.d.clock.now() + wait, failed + 1)
        }
      },
      expiresAt - this.d.clock.now(),
      (h) => this.cardTimers.set(cardId, h),
    )
  },

  expireCard(this: CardsCtx, card: CardT): void {
    if (this.d.store.getCard(card.id)?.state !== 'pending') return
    closeCard(this, card.id, 'expired')
  },

  /** The `card.resolve` frame: device check, duplicate check, step-up, then the card-state check. The `case` of that name in Hub.onAppFrameBuiltin. */
  async onCardResolve(
    this: CardsCtx,
    a: AppConn,
    frame: FrameOf<'card.resolve'>,
    raw: Record<string, unknown>,
  ): Promise<void> {
    const store = this.d.store
    if (!this.ownerDeviceOk(a, frame.device_id, frame.id)) return
    const dup = store.seen(`of:${frame.id}`)
    if (dup !== undefined) return this.sendApp(a, mkFrame(this.d.clock, 'ack', { ref: frame.id, seq: dup }))
    const known = store.getCard(frame.card_id)
    if (!known) return this.appError(a, 'card_not_pending', 'unknown card', frame.id)
    // A private card is answered by a sealed `secret.give` or by No thanks; its Save is never a card tap (protocol secret-card.ts).
    if (known.kind === 'secret' && frame.action !== 'kill')
      return this.appError(a, 'bad_frame', 'That card is answered in its own field.', frame.id)
    // No passkey step-up for any card (owner ruling 2026-11-14): the owner's signed tap is the approval, high risk or not.
    const check = checkResolve(store, this.d.clock, frame)
    if (!check.ok) {
      this.appError(a, check.code, check.message, frame.id)
      if (check.expired) this.expireCard(check.expired)
      return
    }
    // A `peer link` card shows its one-time code on the page that approved it (feature card-code/1). A page that cannot draw it is
    // refused HERE, before anything is queued: the Mac would otherwise make a code nobody sees, and block a new one for 15 minutes.
    // The card stays pending, so the owner can approve it from an updated page. Kill and Ask for changes run nothing, so any page may send them.
    if (
      frame.action === 'primary' &&
      !a.cardCode &&
      check.card.fields.some((f) => f.key === CLI_FIELD_KEY && /^talos-app peer link /m.test(f.value))
    )
      return this.appError(a, 'app_update_needed', 'Update the app on this device to approve this card.', frame.id)
    // A dialog card's `answers` must fit its own questions, and a card with one question takes none. Refused here, the card stays
    // pending; the bridge and the Mac check again.
    const dialog = dialogOf(check.card)
    if (
      dialog &&
      frame.action === 'primary' &&
      (dialog.questions === undefined
        ? frame.answers !== undefined
        : frame.choice !== undefined || !dialogAnswersFit(dialog.questions, frame.answers))
    )
      return this.appError(a, 'bad_frame', "the answers don't fit this card's questions", frame.id)
    // A second resolve of the same card finds it no longer pending, whatever the bridge does with the first. The card
    // change is written in the same transaction as the outbox row, so a failed write leaves the card pending.
    let update: StoredFrame | undefined
    const stamped = this.acceptOwner(a, frame, raw, check.card.thread_id, [], () => {
      update = queueDecision(this, frame.card_id)
    })
    if (stamped && update) {
      this.fanOut(update)
      this.cardAnswered(check.card)
    }
    return
  },

  /**
   * A Reply or an Approve that a phone signed with its notification key and posted to `/api/native/act`. By the time it
   * gets here the route has checked the whole chain (`checkNativeAct`) and that the device is pinned and not revoked. This
   * is the same gate the socket path applies, in the same order: the thread or card must exist, a high-risk card is never
   * approved here (it is approved in the app, never from the lock screen; no passkey since 2026-11-14), the card must be pending, unexpired and
   * unchanged, and the text the phone says it showed must be the text this card produces.
   *
   * One transaction from the claim to the outbox row: a crash or a failed write leaves nothing behind (no claim, no event,
   * no card change), so a retry runs from the start and "done" is only ever answered for something that is queued. The
   * sends to the Mac and the apps happen after the commit.
   */
  acceptNativeAct(
    this: CardsCtx,
    check: { frame: NativeActWireT; act: ActBodyT; cert?: ActDeviceCertT },
    raw: Record<string, unknown>,
  ): { ok: true; duplicate: boolean } | { ok: false; status: 400 | 403 | 404 | 409; code: string; message: string } {
    const store = this.d.store
    const f = check.frame
    const act = check.act
    const certified = check.cert !== undefined
    const hash = sha256Hex(`${f.id}\n${f.ts}\n${f.grant}\n${f.body}\n${f.asig}${f.cert ? `\n${f.cert}` : ''}`)
    // An older Mac drops a frame type it does not know. When the last hello says so, say so now instead of "done".
    // One that predates the certificate cannot parse a frame carrying it, so there the Mac must have said it can.
    if (
      (this.bridgeFeatures.known() && !this.bridgeFeatures.has(NATIVE_ACT_FEATURE)) ||
      (certified && !this.bridgeFeatures.has(NATIVE_ACT_DEVICE_FEATURE))
    )
      return {
        ok: false,
        status: 409,
        code: 'mac_update_needed',
        message: 'Update Talos on your Mac to use notification buttons.',
      }
    type Done = { duplicate: boolean; after?: () => void }
    let done: Done
    try {
      done = store.db.transaction((): Done => {
        const claim = store.claimNativeAct(f.device_id, f.id, hash, 24 * 3600_000)
        if (claim === 'same') return { duplicate: true }
        if (claim === 'conflict') throw new NativeRefusal(409, 'replay', 'That action id was already used.')
        if (act.a === 'reply') {
          const threads = this.agentConfig()?.threads ?? DEFAULT_AGENT_CONFIG.threads
          if (!threads.some((t) => t.id === act.thread_id))
            throw new NativeRefusal(404, 'unknown_thread', 'No such thread.')
          const msgId = nativeReplyMessageId(f.id)
          if (store.seen(`cm:${msgId}`) !== undefined) return { duplicate: true }
          const stamped = store.appendEvent({ frame: raw, audience: 'bridge', threadId: act.thread_id })
          store.remember(`cm:${msgId}`, stamped.relay.seq)
          const message: MessageT = {
            id: msgId,
            thread_id: act.thread_id,
            seq: stamped.relay.seq,
            author: 'owner',
            kind: 'text',
            format: 'plain',
            attachments: [],
            via: 'app',
            receipt: 'sent',
            created_at: stamped.relay.received_at,
            text: act.text,
          }
          // The app's own copy, stored for apps: catch-up and thread history show the question even if the app was closed.
          const forApps = this.stampForApps(mkFrame(this.d.clock, 'message.stored', { client_msg_id: msgId, message }))
          // A notification reply gives no indication which of several unread messages the owner saw.
          const unread = ownValue(store.unreadByThread(), act.thread_id) ?? 0
          const read =
            unread <= 1
              ? mkFrame(this.d.clock, 'thread.read', {
                  thread_id: act.thread_id,
                  up_to_seq: store.setRead(act.thread_id, stamped.relay.seq),
                  count: 0,
                })
              : null
          this.enqueueRow(stamped, this.d.env.BUFFER_DAYS * DAY_MS)
          return {
            duplicate: false,
            after: () => {
              this.afterEnqueue(stamped)
              this.fanOut(forApps)
              if (read) this.fanOut(read)
              this.clearNeedsYou(act.thread_id)
            },
          }
        }
        const known = store.getCard(act.card_id)
        if (!known) throw new NativeRefusal(404, 'card_not_pending', 'unknown card')
        // The act-device key approves every kind and risk. The notification key keeps its narrow rule: low risk, and
        // only a card the notification shows whole. Some cards need the app's own signed tap whichever key signed.
        if (actCertAppOnly(known) || (!certified && known.risk === 'high'))
          throw new NativeRefusal(403, 'open_in_app', 'This card is approved in the app, not from a notification.')
        const notice = cardNotice(known)
        if (!certified && !notice.complete)
          throw new NativeRefusal(
            403,
            'open_in_app',
            'This card has more than a notification can show. Open it in the app.',
          )
        if (
          shownHash(notice.text, noticeSubtitle(known.thread_id, this.agentConfig() ?? DEFAULT_AGENT_CONFIG)) !==
          act.shown
        )
          throw new NativeRefusal(
            409,
            'card_hash_mismatch',
            'What the notification showed is not what this card says. Open it in the app.',
          )
        const verdict = checkResolve(store, this.d.clock, {
          card_id: act.card_id,
          action: 'primary',
          payload_hash: act.payload_hash,
        } as FrameOf<'card.resolve'>)
        if (!verdict.ok) throw new NativeRefusal(409, verdict.code, verdict.message, verdict.expired)
        const stamped = store.appendEvent({ frame: raw, audience: 'bridge', threadId: verdict.card.thread_id })
        const update = queueDecision(this, act.card_id)
        this.enqueueRow(stamped, this.d.env.BUFFER_DAYS * DAY_MS)
        return {
          duplicate: false,
          after: () => {
            this.afterEnqueue(stamped)
            this.fanOut(update)
            this.cardAnswered(verdict.card)
          },
        }
      })()
    } catch (e) {
      if (!(e instanceof NativeRefusal)) throw e // the transaction rolled back, claim included; the route answers 500
      if (e.expired) this.expireCard(e.expired)
      return { ok: false, status: e.status, code: e.code, message: e.message }
    }
    done.after?.()
    return { ok: true, duplicate: done.duplicate }
  },

  /**
   * The Mac refused a card decision before acting on it: put the card back to pending so the next tap, from any device,
   * can work. The relay marked the card resolved when it queued the tap, so ANY refusal of that frame must undo it: a
   * clock that is off (`stale`), not pinned, bad signature, step-up, a permission card, an older Mac that cannot parse a
   * native Approve, and whatever code a later Mac adds. A list of codes that roll back was tried first and left every
   * code not on it as a card resolved here and pending on the Mac, which nobody could answer.
   *
   * Keep the Mac's own update and any newer decision. A repeated refusal can arrive after a lost ack.
   * If only the refusal arrived and it says the card is closed, end the wait on every device.
   */
  rollbackRejectedResolve(this: CardsCtx, frame: FrameOf<'error'>): void {
    if (!frame.ref) return
    const store = this.d.store
    const ev = store.getEventByFrameId(frame.ref)
    if (!ev) return
    const cardId = decidedCard(ev.type, ev)
    if (!cardId || decidedAgainSince(store, ev)) return
    if (CARD_CLOSED_ON_MAC.includes(frame.code)) {
      const card = store.getCard(cardId)
      if (card?.state === 'resolved' && !card.resolution && !card.result) closeCard(this, cardId, frame.code)
      this.cardJudged(cardId, true)
    } else this.putCardBackToPending(cardId, 'resolve_rejected')
  },

  /** The card a stored native.act frame approves, or undefined for a reply or a body this build cannot read. */
  nativeApproveCard(this: CardsCtx, body: unknown): string | undefined {
    return approvedCard(body)
  },

  /**
   * A card past its expiry is expired instead. One put back to pending gets its expiry timer again: timers are armed at
   * boot only for cards pending then, so a card that was `resolved` across a restart had none and would stay open here.
   * With `deferred`, the writes are made now but the timer and the fan-out are pushed onto it, for a caller that runs them
   * only once its own transaction has committed.
   */
  putCardBackToPending(this: CardsCtx, cardId: string, reason: string, deferred?: Array<() => void>): void {
    let card: CardT | null
    try {
      card = this.d.store.getCard(cardId)
    } catch {
      return // a card row that no longer opens stays as it is; it must not stop the reports after it
    }
    if (card?.state !== 'resolved' || card.resolution || card.result) return
    const expiresAt = this.d.store.cardExpiresAt(card.id) ?? Date.parse(card.expires_at)
    const expired = expiresAt <= this.d.clock.now()
    const state = expired ? 'expired' : 'pending'
    if (!this.d.store.setCardState(card.id, { state })) return
    const stamped = this.stampForApps(
      mkFrame(this.d.clock, 'card.update', { card_id: card.id, state, reason: expired ? 'expired' : reason }),
    )
    const id = card.id
    const after = [
      () => {
        if (!expired) cardsFrames.scheduleCardExpiry.call(this, id, expiresAt)
        this.fanOut(stamped)
      },
    ]
    this.cardJudged(id, true, after)
    if (deferred) deferred.push(...after)
    else for (const send of after) send()
  },
}

// Keep the state and the update for devices that were away in one transaction.
function closeCard(ctx: CardsCtx, card_id: string, reason: string): void {
  const stamped = ctx.d.store.db.transaction(() => {
    ctx.d.store.setCardState(card_id, { state: 'expired' })
    return ctx.stampForApps(mkFrame(ctx.d.clock, 'card.update', { card_id, state: 'expired', reason }))
  })()
  ctx.fanOut(stamped)
}

// Commit the update with the tap so other devices see it even while the Mac sleeps. Only the Mac supplies
// a resolution. A refusal still returns the card to pending through putCardBackToPending.
function queueDecision(ctx: CardsCtx, card_id: string): StoredFrame {
  ctx.d.store.setCardState(card_id, { state: 'resolved' })
  return ctx.stampForApps(mkFrame(ctx.d.clock, 'card.update', { card_id, state: 'resolved' }))
}

/** A native action the relay refuses. Thrown inside the transaction so everything it wrote is rolled back. */
class NativeRefusal extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
    readonly expired?: CardT,
  ) {
    super(message)
  }
}
