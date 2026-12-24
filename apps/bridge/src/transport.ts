// How the bridge gets frames to the relay. The live bridge sends over the socket, keeps every durable frame in a
// persisted outbox until the relay acks it, and falls back to the signed HTTP API; headless processes only have HTTP.
import { type Frame, MAX_FRAME_BYTES } from '@talos-app/protocol'
import type { Clock } from './clock.ts'
import { HeldSeen } from './held-seen.ts'
import type { HistoryStore } from './history-store.ts'
import type { Logger } from './log.ts'
import { type BridgeToRelayFrame, HTTP_POSTABLE, type RelayHttp } from './relay-http.ts'

export type DurableResult = { state: 'acked'; seq?: number } | { state: 'queued' }

export interface Transport {
  readonly live: boolean
  /**
   * Frames the relay stores (reply, card.*, transcript, thread.*, config.sync, inbox.update, device.pinned).
   * `record` writes what goes with the frame (its history row). Only the live bridge's transport runs it, in the transaction
   * that queues the frame, so both are kept or neither is; use `sendRecorded` (recorded-send.ts) instead of passing it.
   */
  sendDurable(frame: Frame, record?: () => void): Promise<DurableResult>
  /** ack, error, receipt, status, history.page. Dropped when there is no socket, except a `seen` receipt (held-seen.ts). */
  sendEphemeral(frame: Frame): boolean
  /**
   * Like sendEphemeral, but waits for the answer where there is one to wait for (a thread session: the hub says whether the
   * app connection took the frame). False is a true "not sent"; a missing answer reads as sent, as an older hub never gives one.
   */
  sendEphemeralChecked?(frame: Frame): Promise<boolean>
}

/** What the transport needs from the socket (RelayClient implements it). */
export type Wire = { readonly connected: boolean; send(frame: Record<string, unknown>): boolean }

export const ACK_WAIT_MS = 8000
/**
 * A durable row the relay still has not acked after this long is given up on, and the agent is told. The age is wall-clock
 * time, so a Mac that slept counts: the window is the relay's own week, not a day. Reconnect count alone never drops a
 * row. Rows in `KEPT_UNTIL_DELIVERED` are not under this limit (see `KEPT_CEILING_MS`), except the bridge's own notices.
 */
export const OUTBOX_RETENTION_MS = 7 * 24 * 3_600_000

/**
 * Rows that are never given up on for their age: what the agent said and what became of a card. Dropping a reply leaves
 * the owner without an answer the Mac's history says was given; dropping a `card.update` leaves the card in the app on a
 * state the Mac has moved past, with nothing that sends it again. They wait for the relay however long it is away.
 * The outbox counts an attempt each time a row is put on a live socket, so waiting through an outage adds none.
 */
export const KEPT_UNTIL_DELIVERED: ReadonlySet<string> = new Set(['reply', 'card.create', 'card.update'])

/**
 * The one ceiling on a kept row: the relay has been offered it this many times and it is this old, and still no ack and
 * no refusal. That is a frame the relay chokes on, not a relay that is away (a row that waited out a long outage has
 * hardly been tried), and it would otherwise be resent on every `ready` for good. Both must hold.
 */
export const KEPT_CEILING_MS = 30 * 24 * 3_600_000
export const KEPT_CEILING_ATTEMPTS = 20

/** A reply row written by the bridge itself (a notice), not by the agent. */
function isOwnNotice(type: string, json: string): boolean {
  if (type !== 'reply') return false
  try {
    return (JSON.parse(json) as { message?: { author?: unknown } }).message?.author === 'system'
  } catch {
    return false
  }
}

/** The outbox insert failed, so the frame was never queued or sent: nothing can deliver it. */
export class OutboxEnqueueError extends Error {}

/** The relay closes the socket (and HTTP answers 413) for any frame whose JSON text is over MAX_FRAME_BYTES. */
export class FrameTooLargeError extends Error {
  constructor(
    readonly type: string,
    readonly bytes: number,
  ) {
    super(`${type} frame is too large (${bytes} bytes; the relay accepts at most ${MAX_FRAME_BYTES}). Shorten it.`)
  }
}

/** The bridge a command-line message goes through is not running: nothing was sent (R0754). The message is exactly what the owner reads. */
export const NOT_RUNNING = "Talos isn't running on this computer, so nothing was sent. Start Talos and try again."
/** The bridge took the line, or may have, and its answer never came: what it was asked may or may not have happened. */
export const ANSWER_LOST =
  'Talos stopped answering before it said this was sent. It may or may not have gone, so check the thread before you send it again.'
export class AnswerLostError extends Error {
  constructor() {
    super(ANSWER_LOST)
  }
}

export class BridgeNotRunningError extends Error {
  constructor() {
    super(NOT_RUNNING)
  }
}

/**
 * What a thread session says when the main bridge is not there for its send. Talos IS running (the session is its own), so
 * these name what is not answering, and neither says Main IS restarting. `down`: nothing says Main is on its way, or a wait
 * already ran out, so it failed at once. `cap`: it waited and Main did not answer in time. Both mean nothing was sent; where
 * it may have been, the session gets ANSWER_LOST instead.
 */
export const MAIN_NOT_ANSWERING =
  "Talos's main session on this computer isn't answering, so nothing was sent. Try again in a minute or two."
export const mainNotBack = (heldMs: number) =>
  `Talos's main session on this computer did not answer within ${Math.max(1, Math.round(heldMs / 1000))} seconds, so nothing was sent. Try again in a few minutes.`
export class MainNotAnsweringError extends Error {
  constructor(
    readonly why: 'down' | 'cap',
    heldMs: number,
  ) {
    super(why === 'cap' ? mainNotBack(heldMs) : MAIN_NOT_ANSWERING)
  }
}

/** The tool call ended (cancelled, or its time ran out) while the send was waiting for Main: nothing was sent. */
export const SEND_CANCELLED = 'This call ended before Talos could send it, so nothing was sent.'
export class SendCancelledError extends Error {
  constructor() {
    super(SEND_CANCELLED)
  }
}

/** The relay answered a durable frame with error{ref}: it will never accept it, so it is not retried. */
export class RelayRejectedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`the relay rejected it (${code}): ${message}`)
  }
}

/**
 * An older relay answers a card of a kind it has never heard of with `bad_frame` at `card.kind`. That is the relay being
 * behind, not the card being wrong, and the agent should hear which, so the owner is told to update the relay.
 */
export function refusedCardKind(type: string | undefined, json: string | undefined, code: string, message: string) {
  if (type !== 'card.create' || code !== 'bad_frame' || !/ at card\.kind$/.test(message) || !json) return undefined
  try {
    const kind = (JSON.parse(json) as { card?: { kind?: unknown } }).card?.kind
    return typeof kind === 'string' ? kind : undefined
  } catch {
    return undefined
  }
}

export type DropReason = 'too_large' | 'expired' | 'refused' | 'unreadable'

export const frameBytes = (frame: unknown): number => Buffer.byteLength(JSON.stringify(frame))

export function assertFrameFits(frame: { type: string }): void {
  const bytes = frameBytes(frame)
  if (bytes > MAX_FRAME_BYTES) throw new FrameTooLargeError(frame.type, bytes)
}

/** The card a `card.create` frame makes. */
const createdCard = (frame: Frame): string | undefined => (frame.type === 'card.create' ? frame.card.id : undefined)

/**
 * The frame a row was queued for, or undefined when its JSON is damaged. That includes JSON that parses but is not that frame any
 * more (`null`, `{}`, another id): the relay's ack or refusal names the frame id, so such a row would be resent on every `ready` for good.
 */
function readRow(row: { id: string; type: string; json: string; card_id?: string | null }) {
  try {
    const f = JSON.parse(row.json) as { id?: unknown; type?: unknown; card?: { id?: unknown } | null } | null
    if (f?.id !== row.id || f.type !== row.type) return undefined
    if (row.card_id && f.card?.id !== row.card_id) return undefined
    return f as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** What an outbox row says about itself beside its JSON. */
const rowRef = (row: { card_id?: string | null; created_at: number }) => ({
  ...(row.card_id ? { cardId: row.card_id } : {}),
  queuedAt: row.created_at,
})

type Settled = { seq: number | undefined } | { rejected: RelayRejectedError }

export class LiveTransport implements Transport {
  readonly live = true
  /** Whether the relay socket is up and signed in. */
  get connected(): boolean {
    return this.client.connected
  }
  private waiters = new Map<string, (r: Settled) => void>()
  private readonly seen = new HeldSeen((f) => this.client.send(f as unknown as Record<string, unknown>))

  constructor(
    private readonly client: Wire,
    private readonly store: HistoryStore,
    private readonly http: RelayHttp,
    private readonly clock: Clock,
    private readonly log: Logger,
    /** Called for every row given up on, so the agent can be told. */
    private readonly onDrop: (row: {
      id: string
      type: string
      /** The frame as it was queued, so the notice can name the thread and the message or card it was. */
      json: string
      reason: DropReason
      cardKind?: string
      /** For `card.create`: its card, known even when the JSON cannot be read (absent for a row an older build queued). */
      cardId?: string
      /** When it was queued (ms). */
      queuedAt?: number
      /** For `expired`: how long it waited and how often the relay was offered it. */
      ageMs?: number
      attempts?: number
    }) => void = () => {},
  ) {}

  /** The relay's `ack{ref, seq}` for something we sent. */
  onAck(ref: string, seq: number | undefined) {
    const row = this.store.outboxGet(ref)
    // before the row goes: a crash in between sends the frame once more, and never leaves a waiting card with no copy
    if (row) this.keepCreate(row)
    this.store.outboxDelete(ref)
    if (seq !== undefined && row?.type === 'reply') {
      try {
        this.store.setSeq((JSON.parse(row.json) as { message: { id: string } }).message.id, seq)
      } catch {
        // a malformed row cannot be linked to a message; the ack still counts
      }
    }
    const w = this.waiters.get(ref)
    if (w) {
      this.waiters.delete(ref)
      w({ seq })
    }
  }

  /** The relay took a card.create: `resendWaitingCards` needs it, so it is kept beside the card. */
  private keepCreate(row: { id: string; type: string; json: string }) {
    if (row.type !== 'card.create') return
    try {
      this.store.keepCardFrame((JSON.parse(row.json) as { card: { id: string } }).card.id, row.json)
    } catch (e) {
      // the ack still counts; this card is only not sent again if the relay ever loses it
      this.log.warn('card frame not kept', { type: row.type, id: row.id, error: (e as Error).message })
    }
  }

  /**
   * A permission card's explanation is kept as soon as it is queued, not when the relay takes it: it can say that the call does
   * not match what it claims, and a card that comes back must never come back without that.
   */
  private keepExplain(frame: Frame) {
    if (frame.type !== 'card.update' || !frame.explain || frame.state !== 'pending') return
    try {
      this.store.keepCardExplain(frame.card_id, JSON.stringify(frame))
    } catch (e) {
      this.log.warn('card frame not kept', { type: frame.type, id: frame.id, error: (e as Error).message })
    }
  }

  /**
   * After `ready`, before the outbox: sends every card that still waits for the owner once more, for a relay that was put back
   * to an earlier backup (#2225). They are the frames the relay took, with the same ids. A relay that has them acks them and
   * does nothing else (it keeps the ids of the Mac's frames for good), so a card whose tap is still on its way here stays
   * answered; one that lost the card stores and shows it again. The explanation goes twice: inside the card, so the card never
   * shows without it, and as its own update, for a backup from between the two (that relay has the card, so it ignores the
   * card.create). Not queued: the next `ready` sends them again anyway. A card.create the relay never acked is still in the
   * outbox and goes out from there.
   */
  resendWaitingCards() {
    let cards: ReturnType<HistoryStore['waitingCardFrames']> = []
    try {
      cards = this.store.waitingCardFrames(this.clock.now())
    } catch (e) {
      // the rest of `ready` goes on; the next one tries again
      this.log.warn('waiting cards not sent again', { error: (e as Error).message })
    }
    for (const c of cards) {
      try {
        const create = JSON.parse(c.create) as Extract<Frame, { type: 'card.create' }>
        const update = c.explain ? (JSON.parse(c.explain) as Extract<Frame, { type: 'card.update' }>) : undefined
        const whole = update ? { ...create, card: { ...create.card, explain: update.explain } } : create
        // the relay hangs up on a frame that is too large, and would do so at every `ready`
        this.sendEphemeral(frameBytes(whole) > MAX_FRAME_BYTES ? create : whole)
        // one the relay never acked goes out with the outbox, right after this
        if (update && !this.store.outboxGet(update.id)) this.sendEphemeral(update)
      } catch (e) {
        // the other cards still go
        this.log.warn('waiting card not sent again', { id: c.id, error: (e as Error).message })
      }
    }
  }

  /** The relay's `error{ref}` for a frame we sent: a durable frame it refused is dropped from the outbox for good. */
  onError(ref: string, code: string, message: string): boolean {
    const row = this.store.outboxGet(ref)
    const w = this.waiters.get(ref)
    if (!row && !w) return false
    this.store.outboxDelete(ref)
    const kind = refusedCardKind(row?.type, row?.json, code, message)
    this.log.warn('relay rejected a durable frame; dropped from the outbox', {
      type: row?.type,
      id: ref,
      code,
      ...(kind ? { card_kind: kind } : {}),
    })
    if (w) {
      this.waiters.delete(ref)
      const why = kind ? `${message}. The relay does not know the card kind "${kind}". Update the relay.` : message
      w({ rejected: new RelayRejectedError(code, why) })
    } else if (row) {
      // nobody is waiting on it (a row resent after a reconnect): the agent was told "queued", so it must hear this
      this.onDrop({
        id: row.id,
        type: row.type,
        json: row.json,
        reason: 'refused',
        ...rowRef(row),
        ...(kind ? { cardKind: kind } : {}),
      })
    }
    return true
  }

  sendEphemeral(frame: Frame): boolean {
    return this.seen.offer(frame)
  }

  /** After `ready`: the `seen` receipts the last link did not take. */
  flushSeen() {
    this.seen.flush()
  }

  async sendDurable(frame: Frame, record?: () => void): Promise<DurableResult> {
    assertFrameFits(frame)
    const queue = () =>
      this.store.outboxAdd(frame.id, frame.type, JSON.stringify(frame), this.clock.now(), createdCard(frame))
    try {
      if (record) {
        // committed before the frame goes out, so the relay's ack finds the history row
        this.store.db
          .transaction(() => {
            queue()
            record()
          })
          .immediate()
      } else queue()
    } catch (e) {
      throw new OutboxEnqueueError((e as Error).message, { cause: e })
    }
    this.keepExplain(frame)
    if (this.client.connected) {
      const acked = new Promise<Settled>((resolve) => this.waiters.set(frame.id, resolve))
      let timer: unknown
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = this.clock.setTimeout(() => resolve('timeout'), ACK_WAIT_MS)
      })
      this.client.send(frame as unknown as Record<string, unknown>)
      const r = await Promise.race([acked, timeout])
      this.clock.clearTimeout(timer)
      if (r !== 'timeout') {
        if ('rejected' in r) throw r.rejected
        return { state: 'acked', ...(r.seq !== undefined ? { seq: r.seq } : {}) }
      }
      this.waiters.delete(frame.id)
    }
    if (HTTP_POSTABLE.has(frame.type)) {
      try {
        const res = await this.http.post(frame as BridgeToRelayFrame)
        this.onAck(frame.id, res.ack.seq)
        return { state: 'acked', ...(res.ack.seq !== undefined ? { seq: res.ack.seq } : {}) }
      } catch (e) {
        this.log.warn('http post fallback failed', { type: frame.type, error: (e as Error).message })
      }
    }
    return { state: 'queued' }
  }

  private expired(row: { type: string; json: string; created_at: number; attempts: number }): 'expired' | undefined {
    const age = this.clock.now() - row.created_at
    if (age <= OUTBOX_RETENTION_MS) return undefined
    // The bridge's own notices are news, not answers: after a long outage a pile of week-old ones would all land at
    // once. They go the way of every other row.
    if (!KEPT_UNTIL_DELIVERED.has(row.type) || isOwnNotice(row.type, row.json)) return 'expired'
    return age > KEPT_CEILING_MS && row.attempts >= KEPT_CEILING_ATTEMPTS ? 'expired' : undefined
  }

  /**
   * After `ready`: resend every durable frame the relay has not acked, oldest first. Receivers dedupe on id.
   * `idleOnly` (a periodic retry on a link that stayed up) skips a row whose own send is still waiting for its ack.
   */
  flushOutbox(opts: { idleOnly?: boolean } = {}) {
    for (const row of this.store.outboxList()) {
      if (opts.idleOnly && this.waiters.has(row.id)) continue
      // a row the relay cannot take (too big) would make it hang up on every `ready`; one older than the retention
      // window is given up on, unless it is a reply or a card. A plain missing ack is retried on every `ready`.
      const reason = Buffer.byteLength(row.json) > MAX_FRAME_BYTES ? 'too_large' : this.expired(row)
      if (reason) {
        this.log.warn('dropping an undeliverable outbox row', { type: row.type, id: row.id, reason })
        this.store.outboxDelete(row.id)
        this.onDrop({
          id: row.id,
          type: row.type,
          json: row.json,
          reason,
          ...rowRef(row),
          ...(reason === 'expired' ? { ageMs: this.clock.now() - row.created_at, attempts: row.attempts } : {}),
        })
        continue
      }
      const frame = readRow(row)
      if (!frame) {
        // a row that is not its frame can never be delivered: say so, like every other row given up on
        this.log.warn('dropping an unreadable outbox row', { type: row.type, id: row.id })
        this.store.outboxDelete(row.id)
        this.onDrop({ id: row.id, type: row.type, json: row.json, reason: 'unreadable', ...rowRef(row) })
        continue
      }
      try {
        if (opts.idleOnly && !this.client.connected) continue
        this.store.outboxAttempt(row.id)
        this.client.send(frame)
      } catch (e) {
        // a store or socket error is not the row's fault: it stays queued for the next pass
        this.log.warn('outbox row not sent this pass', { type: row.type, id: row.id, error: (e as Error).message })
      }
    }
  }
}

export class HttpTransport implements Transport {
  readonly live = false
  constructor(
    private readonly http: RelayHttp,
    private readonly store: Pick<HistoryStore, 'keepCardFrame'>,
  ) {}

  async sendDurable(frame: Frame): Promise<DurableResult> {
    assertFrameFits(frame)
    if (!HTTP_POSTABLE.has(frame.type)) throw new Error(`${frame.type} needs a live session (TALOS_APP_BRIDGE=1)`)
    const res = await this.http.post(frame as BridgeToRelayFrame)
    if (frame.type === 'card.create')
      try {
        this.store.keepCardFrame(frame.card.id, JSON.stringify(frame)) // the live bridge sends it again (resendWaitingCards)
      } catch {
        // the relay has the card: a failed copy must not read as a failed send
      }
    return { state: 'acked', ...(res.ack.seq !== undefined ? { seq: res.ack.seq } : {}) }
  }

  sendEphemeral(): boolean {
    return false
  }
}
