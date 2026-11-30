// Typing into a type view, AT MOST ONCE on the page's side (docs/PROTOCOL.md, "Typing"). `n` counts 1, 2, 3... per term_id and ONE
// frame is in flight at a time (stop and wait): keys typed meanwhile wait in memory and go out together, up to 1 KiB a frame, when
// the Mac acks. So an ack is unambiguous: `n` equal to the frame in flight means it was written; a smaller `n` is the Mac saying
// where it is after refusing a frame (a gap, a late one), and then the frame and everything waiting are Not sent.
//
// NEVER re-sent: whatever is not acked when the view ends, the connection drops, the Mac refuses, or the Mac stops answering is
// shown as Not sent and DROPPED; the owner retypes. Nothing typed is kept anywhere: not in storage, a draft, a log or a report. Only
// COUNTS are kept for the screen (how many characters were not sent), and they are cleared by the next acked frame.
import { TERM_INPUT_MAX_BYTES } from '@talos-app/protocol'

export type InputState = {
  /** Keys waiting or in flight (not yet acked). */
  waiting: number
  /** Keys that never left this page and are gone: the owner types them again. 0 when none. */
  notSent: number
  /** Keys in a frame that WAS sent and was not acked: it may have reached the pane (the Mac takes frames up to 2 minutes old). */
  maybe: number
  /** The relay refused the last frame as too fast (certainly not forwarded): the view goes on; cleared by the next acked frame. */
  rateLimited: boolean
}

export type InputDeps = {
  /**
   * Puts frame `n` on the socket (signed, never queued). Rejects when it cannot. `refused(code, n)` is called ONLY for a real
   * `error{ref}` that names this frame (never for a socket that closed or an answer that did not come); `done()` forgets the frame
   * once its ack arrived.
   */
  send(
    n: number,
    bytes: Uint8Array,
    hooks: { refused(code: string, n: number): void },
  ): Promise<{ done(): void } | undefined>
  onState(s: InputState): void
  /** The Mac has not answered a frame in this long: the view is not usable (the caller ends it). */
  onStalled(): void
  /** The Mac or the relay answered out of step (an ack below the frame in flight, an error naming it): the view cannot go on. */
  onBroken(): void
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
}

/** The longest a frame waits for its ack before the Mac is called unresponsive. */
export const INPUT_ACK_MS = 15_000

// biome-ignore lint/suspicious/noControlCharactersInRegex: telling control bytes apart is the point
const CONTROL_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[OP][\x20-\x7e]|\x1b[\x20-\x7e]|[\x00-\x1f\x7f]/gu

/** How many keys these bytes are: one per character, and one per control sequence (Esc, an arrow, ^C, Enter): `hello\r` is 6. */
export function keysIn(bytes: Uint8Array): number {
  const text = new TextDecoder().decode(bytes)
  const sequences = text.match(CONTROL_SEQUENCE) ?? []
  return [...text.replace(CONTROL_SEQUENCE, '')].length + sequences.length
}

type Chunk = { bytes: Uint8Array; keys: number }

export class TermInput {
  private next = 1
  private queue: Chunk[] = []
  private queued = 0
  private queuedKeys = 0
  private flight: { n: number; keys: number; timer: unknown; done?: () => void } | null = null
  private slow = false
  /** Acks above the frame in flight that were ignored (a count; nothing else is kept). */
  ignoredAcks = 0
  private notSent: number
  private maybe = 0
  private open = true

  constructor(
    private d: InputDeps,
    /** Keys typed before this input existed (the view was still opening): Not sent, cleared by the first acked frame. */
    startNotSent = 0,
  ) {
    this.notSent = startNotSent
  }

  private state() {
    this.d.onState({
      waiting: this.queuedKeys + (this.flight?.keys ?? 0),
      notSent: this.notSent,
      maybe: this.maybe,
      rateLimited: this.slow,
    })
  }

  /** The owner typed `bytes` (a key, a pasted line). Returns false when this input is over (nothing is kept). */
  type(bytes: Uint8Array): boolean {
    if (!this.open || bytes.length === 0) return false
    const keys = keysIn(bytes)
    this.queue.push({ bytes, keys })
    this.queued += bytes.length
    this.queuedKeys += keys
    this.state()
    this.pump()
    return true
  }

  private pump() {
    if (!this.open || this.flight || this.queued === 0) return
    const frame = new Uint8Array(Math.min(TERM_INPUT_MAX_BYTES, this.queued))
    let at = 0
    let keys = 0
    while (at < frame.length) {
      const head = this.queue[0] as Chunk
      const take = Math.min(head.bytes.length, frame.length - at)
      frame.set(head.bytes.subarray(0, take), at)
      at += take
      if (take === head.bytes.length) {
        keys += head.keys
        this.queue.shift()
      } else {
        const part = Math.ceil((head.keys * take) / head.bytes.length)
        keys += part
        this.queue[0] = { bytes: head.bytes.subarray(take), keys: Math.max(0, head.keys - part) }
      }
    }
    this.queued -= frame.length
    this.queuedKeys = Math.max(0, this.queuedKeys - keys)
    const n = this.next
    const timer = this.d.setTimer(() => this.stalled(), INPUT_ACK_MS)
    this.flight = { n, keys, timer }
    this.state()
    // It could not go on the socket (offline, not pinned): it never left, so it is Not sent and its n is still free.
    this.d
      .send(n, frame, { refused: (code, at) => this.refused(code, at) })
      .then((h) => {
        if (this.flight?.n === n) this.flight.done = h?.done
        else h?.done() // acked or ended before the send resolved
      })
      .catch(() => this.neverLeft(n))
  }

  /** `term.input_ack{n}` from the Mac. */
  ack(n: number): void {
    const f = this.flight
    if (!this.open || !f) return
    // One frame is in flight, so an honest Mac acks exactly its n. A smaller n is a Mac that is out of step with this page (a
    // frame it never got): the view is not safe to type into, and no n is ever reused. A larger one acks what was never sent: ignored.
    if (n < f.n) {
      this.broken(f.n)
      return
    }
    if (n > f.n) {
      this.ignoredAcks++
      return
    }
    this.d.clearTimer(f.timer)
    f.done?.() // the frame's pending entry is forgotten
    this.flight = null
    this.next = f.n + 1
    this.notSent = 0
    this.maybe = 0
    this.slow = false
    this.state()
    this.pump()
  }

  /** An error named frame `n`: only the frame in flight counts (an earlier one's late error is nothing). */
  private refused(code: string, n: number) {
    const f = this.flight
    if (!this.open || !f || f.n !== n) return
    if (code === 'rate_limited') {
      // the relay refused it before forwarding anything: certainly not written, its n is free, and the view goes on
      this.d.clearTimer(f.timer)
      this.flight = null
      this.notSent += f.keys + this.queuedKeys
      this.clearQueue()
      this.slow = true
      this.state()
      return
    }
    this.broken(n)
  }

  private neverLeft(n: number) {
    const f = this.flight
    if (!f || f.n !== n) return
    this.d.clearTimer(f.timer)
    this.flight = null
    this.notSent += f.keys + this.queuedKeys
    this.clearQueue()
    this.state()
  }

  private clearQueue() {
    this.queue = []
    this.queued = 0
    this.queuedKeys = 0
  }

  /** An error named the frame in flight, or an ack came out of step: it may have been written, so the view ends and n is never reused. */
  private broken(n: number) {
    if (!this.open || !this.flight || this.flight.n !== n) return
    this.end()
    this.d.onBroken()
  }

  private stalled() {
    if (!this.flight) return
    this.end()
    this.d.onStalled()
  }

  /** What was sent and not acked may have reached the pane; what never left the page is Not sent. */
  private end() {
    this.open = false
    if (this.flight) this.d.clearTimer(this.flight.timer)
    this.maybe += this.flight?.keys ?? 0
    this.flight?.done?.()
    this.notSent += this.queuedKeys
    this.flight = null
    this.clearQueue()
    this.state()
  }

  /** The view ended or the connection dropped: everything unacked is accounted for, and nothing more is taken. */
  stop(): void {
    if (!this.open) return
    this.end()
  }
}
