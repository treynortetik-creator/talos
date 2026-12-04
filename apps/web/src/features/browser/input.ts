// What the owner does in the page, sent to the Mac AT MOST ONCE (the terminal's rule, docs/PROTOCOL.md "Typing"). `n` counts 1, 2, 3
// per view; the frames go out ONE AT A TIME, in order (each is signed, so two in flight could swap), at most 50 a second, under the
// relay's own 60 (what is over waits its turn; a `move` replaces a waiting `move`, a `wheel` adds to a waiting `wheel`, so a fast
// mouse costs one frame).
//
// A frame that could not go on the socket (offline, not pinned) never left: it is Not sent, its n is still free, and everything
// waiting behind it is Not sent too. The relay answers `rate_limited` for a frame it never passed on (a slow link can deliver a
// second's frames at once), so nothing from that n on can have been carried out: those go again, same numbers, after a pause. Any
// other refusal, or too many of these in a row, means the view is out of step with the Mac and it ends. What was done is kept in
// memory only, and only for as long as a refusal of it can still arrive: the screen gets COUNTS.
import type { BrowserInputHooks } from '../../lib/browserClient.ts'
import { APP_REQUEST_SETTLE_MS } from '../../lib/socket-constants.ts'
import { fitEvent } from './clamp.ts'
import type { BrowserEv } from './types.ts'

export type BrowserInputState = {
  /** Events waiting for their turn. */
  waiting: number
  /** Events that never left this page and are gone: the owner does them again. */
  notSent: number
}

export type BrowserInputDeps = {
  /** Puts frame `n` on the socket (signed, never queued); rejects when it cannot. See BrowserClient.input for the hooks. */
  send(n: number, ev: BrowserEv, hooks: BrowserInputHooks): Promise<void>
  onState(s: BrowserInputState): void
  /** Events that never left this page and are gone (a send that could not go on the socket, with what waited behind it). */
  onDropped?(evs: BrowserEv[]): void
  /** A frame was refused (`code`) and cannot go again: the view is out of step with the Mac and cannot go on. */
  onBroken(code: string): void
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  perSecond?: number
}

/** The most events that wait; past it the new ones are Not sent. */
export const INPUT_QUEUE_MAX = 256
/** Frames a second from this page: under the relay's limit (BROWSER_INPUT_PER_S), with room for a link that bunches them. */
export const BROWSER_PAGE_INPUT_PER_S = 50
/** After `rate_limited`, how long until the refused frames go again: the relay counts over one second. */
export const RATE_PAUSE_MS = 1000
/** This many `rate_limited` rounds close together end the view. */
export const RATE_ROUNDS_MAX = 5

export class BrowserInput {
  private next = 1
  private queue: BrowserEv[] = []
  private busy = false
  private open = true
  private notSent: number
  /** When the frames of the last second went out (times only). */
  private sentAt: number[] = []
  private timer: unknown = null
  /** The frames put out lately, oldest first: what a `rate_limited` refusal sends again. */
  private recent: Array<{ n: number; ev: BrowserEv; at: number }> = []
  /** Raised when frames are taken back to go again: word about an attempt made before then no longer counts. */
  private attempt = 0
  private rounds = 0
  private limitedAt = Number.NEGATIVE_INFINITY

  constructor(
    private d: BrowserInputDeps,
    /** Events done before this input existed (the view was still opening): Not sent, cleared by the first one that goes out. */
    startNotSent = 0,
  ) {
    this.notSent = startNotSent
  }

  private idle(): boolean {
    return !this.open || (!this.busy && this.queue.length === 0 && this.timer === null)
  }
  private waiters: Array<() => void> = []
  /** Resolves once everything pushed so far has gone out, or this input is over. */
  settled(): Promise<void> {
    return new Promise((resolve) => {
      if (this.idle()) resolve()
      else this.waiters.push(resolve)
    })
  }

  private state() {
    if (this.idle()) for (const w of this.waiters.splice(0)) w()
    this.d.onState({ waiting: this.queue.length + (this.busy ? 1 : 0), notSent: this.notSent })
  }

  /** Whether nothing is waiting, in flight or paused: everything pushed has gone out (or this input is over). */
  isIdle(): boolean {
    return this.idle()
  }

  /** Drops the waiting events `keep` does not name (they are Not sent) and returns them: what was queued before a close is never replayed. */
  dropWaiting(keep: (ev: BrowserEv) => boolean): BrowserEv[] {
    const dropped = this.queue.filter((ev) => !keep(ev))
    this.queue = this.queue.filter(keep)
    this.notSent += dropped.length
    this.state()
    return dropped
  }

  /** Puts `evs`, in their order, ahead of everything waiting (key-ups that must go before a close). Not past the rate limit. */
  pushFirst(evs: BrowserEv[]): void {
    if (!this.open) return
    const fit = evs.map(fitEvent).filter((e): e is BrowserEv => e !== null)
    this.queue.unshift(...fit)
    this.state()
    this.pump()
  }

  /**
   * The owner did `ev`. False when this input is over: it is Not sent. `how`: 'over-cap' takes it past a full queue (a key-up must
   * go).
   */
  push(raw: BrowserEv, how: 'fifo' | 'over-cap' = 'fifo'): boolean {
    if (!this.open) return false
    // what the protocol would refuse is made to fit, or is Not sent here (never put on the socket to be refused)
    const ev = fitEvent(raw)
    if (!ev) {
      this.notSent++
      this.state()
      return false
    }
    const last = this.queue[this.queue.length - 1]
    if (ev.type === 'move' && last?.type === 'move') this.queue[this.queue.length - 1] = ev
    else if (ev.type === 'wheel' && last?.type === 'wheel')
      // the sum of two turns that each fit may not: it is made to fit again, or the relay refuses it and the view ends
      this.queue[this.queue.length - 1] = fitEvent({ ...ev, dx: last.dx + ev.dx, dy: last.dy + ev.dy }) as BrowserEv
    else if (this.queue.length >= INPUT_QUEUE_MAX && how === 'fifo') {
      this.notSent++
      this.state()
      return false
    } else this.queue.push(ev)
    this.state()
    this.pump()
    return true
  }

  private pump() {
    if (!this.open || this.busy || this.timer !== null) return
    const ev = this.queue[0]
    if (!ev) return
    const now = this.d.now()
    const cap = this.d.perSecond ?? BROWSER_PAGE_INPUT_PER_S
    this.sentAt = this.sentAt.filter((t) => now - t < 1000)
    if (this.sentAt.length >= cap) return this.wait((this.sentAt[0] as number) + 1000 - now)
    this.queue.shift()
    this.busy = true
    this.sentAt.push(now)
    const n = this.next
    const attempt = this.attempt
    this.recent = this.recent.filter((f) => now - f.at <= APP_REQUEST_SETTLE_MS)
    this.recent.push({ n, ev, at: now })
    this.state()
    this.d
      .send(n, ev, {
        refused: (code) => this.refused(code, n, attempt),
        cancelled: () => attempt !== this.attempt,
      })
      .then(() => {
        this.busy = false
        if (!this.open) return
        if (attempt === this.attempt) {
          this.next = n + 1
          this.notSent = 0
        }
        this.state()
        this.pump()
      })
      .catch(() => {
        this.busy = false
        if (!this.open) return
        if (attempt !== this.attempt) return this.pump()
        // it never left: its n is still free, and what waits behind it is Not sent too
        this.sentAt.pop()
        this.recent.pop()
        this.notSent += 1 + this.queue.length
        const dropped = [ev, ...this.queue]
        this.queue = []
        this.state()
        this.d.onDropped?.(dropped)
      })
  }

  private wait(ms: number) {
    this.timer = this.d.setTimer(
      () => {
        this.timer = null
        this.pump()
        this.state() // the pause may have been all that was left to wait for
      },
      Math.max(1, ms),
    )
  }

  /** Whether the relay called this page too fast a moment ago: a view that closes now closed over that. */
  slowed(): boolean {
    return this.d.now() - this.limitedAt <= APP_REQUEST_SETTLE_MS
  }

  private refused(code: string, n: number, attempt: number) {
    if (!this.open || attempt !== this.attempt) return
    const from = this.recent.findIndex((f) => f.n === n)
    if (code === 'rate_limited') {
      if (!this.slowed()) this.rounds = 0
      this.limitedAt = this.d.now()
      if (from >= 0 && ++this.rounds <= RATE_ROUNDS_MAX) return this.again(n, from)
    }
    this.stop()
    this.d.onBroken(code)
  }

  /** The relay passed neither `n` nor, therefore, anything after it to a Mac that would take it: they go again. */
  private again(n: number, from: number) {
    this.attempt++
    this.queue.unshift(...this.recent.splice(from).map((f) => f.ev))
    this.next = n
    if (this.timer !== null) this.d.clearTimer(this.timer)
    this.wait(RATE_PAUSE_MS)
    this.state()
  }

  /** The view ended: what never left the page is Not sent, and nothing more is taken. */
  stop(): void {
    if (!this.open) return
    this.open = false
    if (this.timer !== null) this.d.clearTimer(this.timer)
    this.timer = null
    this.notSent += this.queue.length
    this.queue = []
    this.recent = []
    this.state()
  }
}
