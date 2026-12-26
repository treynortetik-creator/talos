// One view of the agent's terminal: opens it (one tap, one `term.open`, tier 'view' or 'type'), draws what the Mac sends, credits it,
// resumes by byte offset after a lag, keeps it alive while the page is looking, and ends it. It owns no screen: `TermSink` is where
// bytes go (xterm in the page, a fake in tests). A view tier has no way to send a key; a type view sends them only through
// `type()`, into input.ts (at most once, never re-sent, nothing kept).
//
// The stream: `term.key{at}` is a picture exact for offset `at` (clear the screen, draw it, and the stream goes on from `at`);
// `term.out{at}` carries the bytes from offset `at`. A frame that is not the next one is never drawn out of order: bytes already
// drawn are skipped, and a gap asks the Mac to resume from the offset drawn. The credit `term.ack{upto}` goes after the bytes
// were drawn, a few frames at a time, and also every 30 s while the page is visible, which is how the Mac knows someone is looking.
import { newUlid, TERM_IDLE_S, TERM_MAX_S, type TermCloseWhy, termBytes } from '@talos-app/protocol'
import { type TalosClient, TalosClientError } from '../../../lib/client.ts'
import { type InputState, keysIn, TermInput } from './input.ts'
import { endedWords, maybeWords, notSentWords, TERM_WORDS } from './words.ts'

export interface TermSink {
  /** Draws bytes (the page decodes them as UTF-8 in streaming mode); calls `done` once they are on screen. */
  write(bytes: Uint8Array, done: () => void): void
  /** Clears the screen and the scrollback (before a keyframe). */
  reset(): void
  /** The pane's size (it never changes because of this page: the Mac's own window changes it). */
  resize(cols: number, rows: number): void
}

export type TermView =
  | { phase: 'idle' }
  | { phase: 'opening'; target: string }
  | {
      phase: 'watching'
      /** 'type' or 'shell' when keys may be sent (the Mac answered a type or shell open). */
      tier: 'view' | 'type' | 'shell'
      target: string
      cols: number
      rows: number
      /** Seconds left of the longest a view stays open, as of `at` (page clock). */
      maxS: number
      openedAt: number
      lagging: boolean
    }
  | { phase: 'ended'; target: string; words: string | null }

export type TermSessionDeps = {
  client: TalosClient
  sink: TermSink
  onView(v: TermView): void
  /** What typing is doing: characters waiting, and how many were Not sent (counts only). */
  onInput?(s: InputState): void
  now?: () => number
  /** The page is on screen (the heartbeat only goes while it is). */
  visible?: () => boolean
}

const ACK_EVERY_FRAMES = 4
const ACK_EVERY_BYTES = 32 * 1024
const ACK_SOON_MS = 100
export const HEARTBEAT_MS = 30_000

export class TermSession {
  private termId: string | null = null
  private view: TermView = { phase: 'idle' }
  private drawn = 0
  /** How far xterm has WRITTEN (its write callback ran): the credit names this, never what was only handed over. */
  private written = 0
  private unackedFrames = 0
  private unackedBytes = 0
  private ackTimer: ReturnType<typeof setTimeout> | null = null
  private beat: ReturnType<typeof setInterval> | null = null
  private offs: Array<() => void> = []
  private gen = 0
  private switchTimer: ReturnType<typeof setTimeout> | null = null
  private switchUntil = 0
  private input: TermInput | null = null
  private inputState: InputState = { waiting: 0, notSent: 0, maybe: 0, rateLimited: false }
  private wantTier: 'view' | 'type' | 'shell' = 'view'
  /** Why the last view ended (a close word or an error code), null when it was neither. */
  why: string | null = null
  /** Keys typed while the view was opening: Not sent, and carried into the input so the next acked key clears them. */
  private openingLost = 0

  constructor(private d: TermSessionDeps) {}

  get id(): string | null {
    return this.termId
  }
  /** How far the stream has been drawn: where a resume asks from. */
  get offset(): number {
    return this.drawn
  }

  private set(v: TermView) {
    this.view = v
    this.d.onView(v)
  }
  private now() {
    return (this.d.now ?? Date.now)()
  }

  /** The owner tapped Watch (tier 'view'), Open (tier 'type') or Open shell (tier 'shell': `target` is only a label, the open carries none). */
  async start(target: string, tier: 'view' | 'type' | 'shell' = 'view'): Promise<void> {
    if (this.view.phase === 'opening' || this.view.phase === 'watching') return
    this.switchUntil = 0
    this.openingLost = 0
    this.why = null
    this.set({ phase: 'opening', target })
    await this.openAttempt(target, tier)
  }

  private async openAttempt(target: string, tier: 'view' | 'type' | 'shell') {
    const term = this.d.client.term
    const termId = `tm_${newUlid()}`
    const gen = ++this.gen
    this.teardown()
    this.termId = termId
    this.drawn = 0
    this.written = 0
    this.unackedFrames = this.unackedBytes = 0
    this.wantTier = tier
    this.inputState = { waiting: 0, notSent: 0, maybe: 0, rateLimited: false }
    this.input = null
    if (!term) return this.fail(target, endedWords('unsupported', tier === 'shell') as string)
    const on = this.d.client.onFrame.bind(this.d.client)
    this.offs = [
      on('term.opened', (f) => f.term_id === termId && this.onOpened(target, f)),
      on('term.key', (f) => f.term_id === termId && this.drawKeyframe(f)),
      on('term.out', (f) => f.term_id === termId && this.onOut(f)),
      on('term.input_ack', (f) => f.term_id === termId && this.input?.ack(f.n)),
      on('term.closed', (f) => f.term_id === termId && this.onClosed(target, f.why)),
    ]
    try {
      await term.open({ termId, ...(tier === 'shell' ? {} : { target }), cols: 80, rows: 24, tier })
    } catch (e) {
      if (gen !== this.gen) return
      if (e instanceof TalosClientError && e.code === 'mac_offline' && this.switchUntil && this.retrySwitch(target))
        return
      this.why = e instanceof TalosClientError ? e.code : null
      this.fail(target, openErrorWords(e, tier === 'shell'))
    }
  }

  /** The owner pressed Close. */
  close(): void {
    const id = this.termId
    this.gen++
    this.stopInput() // the owner closed it: what was not acked is gone, as with any end
    this.teardown()
    if (id) void this.d.client.term?.close(id).catch(() => {})
    this.termId = null
    this.set({ phase: 'idle' })
  }

  /** The terminal cannot be drawn (it did not load, or what it was sent piled up): the view ends, the Mac is told, and the card says why. */
  abort(words: string): void {
    const target = this.view.phase === 'idle' ? 'main' : this.view.target
    const id = this.termId
    this.gen++
    const lost = this.stopInput()
    this.teardown()
    if (id) void this.d.client.term?.close(id).catch(() => {})
    this.termId = null
    this.set({ phase: 'ended', target, words: [words, ...this.lostWords(lost)].filter(Boolean).join(' ') })
  }

  /** The page's connection went away: the relay closed the view with it, so this one is over. */
  connectionLost(): void {
    if (this.view.phase !== 'watching' && this.view.phase !== 'opening') return
    this.onClosed(this.view.target, 'socket_closed')
  }

  dispose(): void {
    this.gen++
    this.stopInput()
    this.teardown()
    const id = this.termId
    if (id && (this.view.phase === 'watching' || this.view.phase === 'opening'))
      void this.d.client.term?.close(id).catch(() => {})
    this.termId = null
  }

  // ---- frames --------------------------------------------------------------------------------------------------------

  /** The owner's window changed size: a shell takes it (the Mac app's pty is resized), the agent's pane never does. */
  resize(cols: number, rows: number): void {
    const v = this.view
    if (v.phase !== 'watching' || v.tier !== 'shell' || !this.termId) return
    if (v.cols === cols && v.rows === rows) return
    void this.d.client.term?.resize(this.termId, cols, rows).catch(() => {})
    this.d.sink.resize(cols, rows)
    this.set({ ...v, cols, rows })
  }

  /** The owner typed `bytes` (a key, a line). False when this view takes no typing: nothing is kept. */
  type(bytes: Uint8Array): boolean {
    if (this.view.phase === 'opening' && this.wantTier !== 'view') {
      // typed before the Mac answered the open: not sent, and said so (never dropped silently)
      this.openingLost += keysIn(bytes)
      this.setInput({ ...this.inputState, notSent: this.openingLost })
      return false
    }
    if (this.view.phase !== 'watching' || this.view.tier === 'view') return false
    return this.input?.type(bytes) ?? false
  }

  /** Keys Not sent so far in this view (a count, never what they were). */
  get notSent(): number {
    return this.inputState.notSent
  }

  private setInput(s: InputState) {
    this.inputState = s
    this.d.onInput?.(s)
  }

  private startInput(termId: string) {
    const term = this.d.client.term
    if (!term) return
    this.input = new TermInput(
      {
        send: (n, bytes, hooks) => term.input(termId, n, bytes, hooks),
        onState: (s) => {
          this.setInput(s)
        },
        onStalled: () => this.abort(this.wantTier === 'shell' ? TERM_WORDS.shellStalled : TERM_WORDS.stalled),
        onBroken: () => this.abort(this.wantTier === 'shell' ? TERM_WORDS.shellOutOfStep : TERM_WORDS.outOfStep),
        setTimer: (f, ms) => setTimeout(f, ms),
        clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
      this.openingLost,
    )
  }

  private onOpened(target: string, f: { cols: number; rows: number; max_s: number; tier: 'view' | 'type' | 'shell' }) {
    if (this.view.phase === 'ended' || this.view.phase === 'idle') return
    const again = this.view.phase === 'watching'
    this.d.sink.resize(f.cols, f.rows)
    if (!again && f.tier !== 'view' && f.tier === this.wantTier && this.termId) this.startInput(this.termId)
    this.set({
      phase: 'watching',
      tier: this.input ? this.wantTier : 'view',
      target,
      cols: f.cols,
      rows: f.rows,
      maxS: Math.min(f.max_s, TERM_MAX_S),
      openedAt: again ? (this.view as { openedAt: number }).openedAt : this.now(),
      lagging: false,
    })
    this.startBeat()
  }

  private drawKeyframe(f: { at: number; bytes_b64: string }) {
    if (this.view.phase !== 'watching') return
    this.d.sink.reset()
    this.drawn = f.at
    this.unackedFrames = this.unackedBytes = 0
    this.draw(termBytes(f.bytes_b64), f.at, true)
    this.markCaughtUp()
  }

  private onOut(f: { at: number; bytes_b64: string }) {
    if (this.view.phase !== 'watching') return
    let bytes = termBytes(f.bytes_b64)
    if (f.at > this.drawn) {
      // a gap: never drawn out of order. The Mac sends again from where this page is.
      void this.d.client.term?.resume(this.termId as string, this.drawn).catch(() => {})
      return
    }
    const skip = this.drawn - f.at
    if (skip >= bytes.length) return // all of it was drawn already
    if (skip > 0) bytes = bytes.subarray(skip)
    this.draw(bytes, this.drawn, false)
    this.markCaughtUp()
  }

  private draw(bytes: Uint8Array, from: number, isKey: boolean) {
    const upto = from + bytes.length
    const id = this.termId
    if (!isKey) this.drawn = upto
    this.d.sink.write(bytes, () => {
      if (id !== this.termId) return
      this.written = isKey ? from : Math.max(this.written, upto) // a picture is not stream bytes: it is exact for its offset
      this.unackedFrames++
      this.unackedBytes += bytes.length
      if (this.unackedFrames >= ACK_EVERY_FRAMES || this.unackedBytes >= ACK_EVERY_BYTES || isKey) this.sendAck()
      else this.ackTimer ??= setTimeout(() => this.sendAck(), ACK_SOON_MS)
    })
  }

  private sendAck() {
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.ackTimer = null
    const id = this.termId
    if (!id || (this.view.phase !== 'watching' && this.view.phase !== 'opening')) return
    this.unackedFrames = this.unackedBytes = 0
    this.d.client.term?.ack(id, this.written)
  }

  private markCaughtUp() {
    if (this.view.phase === 'watching' && this.view.lagging) this.set({ ...this.view, lagging: false })
  }

  // Only a switching response to an owner-opened Main view starts retries. Keys are never sent while opening.
  private retrySwitch(target: string) {
    if (target !== 'main' || this.wantTier === 'shell' || this.view.phase !== 'opening') return false
    const now = this.now()
    this.switchUntil ||= now + TERM_IDLE_S * 1000
    if (now >= this.switchUntil) return false
    this.teardown()
    this.termId = null
    this.switchTimer = setTimeout(() => void this.openAttempt(target, this.wantTier), 5_000)
    return true
  }
  private onClosed(target: string, why: TermCloseWhy | string) {
    if (this.view.phase === 'ended' || this.view.phase === 'idle') return
    if (
      (why === 'switching' || (this.switchUntil && ['restart', 'mac_offline'].includes(why))) &&
      this.retrySwitch(target)
    )
      return
    if (why === 'lag' && this.view.phase === 'watching') {
      // the relay dropped output for this page, and the view is still open: ask again from the offset drawn
      this.set({ ...this.view, lagging: true })
      void this.d.client.term?.resume(this.termId as string, this.drawn).catch(() => {})
      return
    }
    const lost = this.stopInput()
    this.teardown()
    this.termId = null
    this.why = why
    this.set(
      why === 'closed' && lost.notSent + lost.maybe === 0
        ? { phase: 'idle' }
        : {
            phase: 'ended',
            target,
            words:
              [endedWords(why, this.wantTier === 'shell'), ...this.lostWords(lost)].filter(Boolean).join(' ') || null,
          },
    )
  }

  private fail(target: string, words: string) {
    this.stopInput()
    this.teardown()
    this.termId = null
    this.set({ phase: 'ended', target, words })
  }

  // ---- keeping it alive -----------------------------------------------------------------------------------------------

  private startBeat() {
    if (this.beat) return
    // The Mac closes a view after 10 minutes with no word from the page. While this page is on screen it says so now and then
    // (the credit again, with the offset already drawn): a quiet pane is not an idle viewer.
    this.beat = setInterval(() => {
      const id = this.termId
      if (id && (this.d.visible?.() ?? true)) this.d.client.term?.ack(id, this.written)
    }, HEARTBEAT_MS)
  }

  /** Typing ends with the view: what never left the page is Not sent, what was sent and not acked may have reached the pane. */
  private stopInput(): InputState {
    this.input?.stop()
    const lost = this.inputState
    this.input = null
    return lost
  }

  private lostWords(l: InputState): string[] {
    return [notSentWords(l.notSent), maybeWords(l.maybe)].filter((w): w is string => w !== null)
  }

  private teardown() {
    if (this.switchTimer) clearTimeout(this.switchTimer)
    this.switchTimer = null
    for (const o of this.offs) o()
    this.offs = []
    if (this.ackTimer) clearTimeout(this.ackTimer)
    this.ackTimer = null
    if (this.beat) clearInterval(this.beat)
    this.beat = null
  }
}

/** Seconds of the view left, from what the Mac said and when it opened. */
export const secondsLeft = (v: Extract<TermView, { phase: 'watching' }>, now: number): number =>
  Math.max(0, Math.min(v.maxS, TERM_MAX_S) - Math.max(0, Math.floor((now - v.openedAt) / 1000)))

export const IDLE_MINUTES = TERM_IDLE_S / 60

function openErrorWords(e: unknown, shell: boolean): string {
  if (e instanceof TalosClientError) {
    if (e.code === 'mac_offline') return shell ? TERM_WORDS.shellMacAway : TERM_WORDS.macAway
    if (e.code === 'rate_limited') return endedWords('too_many') as string
    if (e.code === 'device_not_pinned') return TERM_WORDS.unpinned
    if (e.code === 'stale') return endedWords('refused') as string
    return e.message
  }
  return TERM_WORDS.loadFailed
}
