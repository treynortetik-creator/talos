// One view of the agent's browser: opens it (one open, one new view_id, signed), draws what the Mac sends, credits every frame
// drawn, follows the tabs, and ends it. It owns no screen: `FrameSink` is where a picture goes (a canvas in the page, a fake in tests).
// What the owner does goes through `act()` into input.ts (at most once, never re-sent). Frames are never stored: only the latest
// one is held while it waits its turn to be drawn, and it is dropped the moment it is drawn.
//
// The Mac has no separate "opened" frame: the view is open when its first `browser.frame` or `browser.tabs` arrives. A view that
// ends (`browser.closed`, a dropped connection, a refused input) is over; opening again is a new tap and a new view_id.
import { BROWSER_JPEG_MAX_BYTES, BROWSER_SIZE_MAX, b64urlDecode, type FrameOf, newUlid } from '@talos-app/protocol'
import { type TalosClient, TalosClientError } from '../../lib/client.ts'
import { BrowserInput, type BrowserInputState } from './input.ts'
import type { BrowserEv, BrowserTab } from './types.ts'
import { BROWSER_WORDS, closedWords, notSentWords } from './words.ts'

export interface FrameSink {
  /** Draws a JPEG; resolves once it is on screen, rejects when it cannot be decoded. */
  draw(jpeg: Uint8Array, w: number, h: number): Promise<void>
}

export type BrowserViewState =
  | { phase: 'idle' }
  | { phase: 'opening' }
  | {
      phase: 'watching'
      url: string
      title: string
      tabs: BrowserTab[]
      /** The size of the picture last drawn, in frame pixels (0 before the first). */
      w: number
      h: number
    }
  | { phase: 'ended'; words: string }

type FrameIn = FrameOf<'browser.frame'>

/** The area an open asks for: whole pixels, at least 1, at most what the protocol takes. */
const openSize = (n: number) => Math.min(BROWSER_SIZE_MAX, Math.max(1, Math.round(n)))

export type BrowserSessionDeps = {
  client: TalosClient
  sink: FrameSink
  onView(v: BrowserViewState): void
  onInput?(s: BrowserInputState): void
  now?: () => number
}

export class BrowserSession {
  private viewId: string | null = null
  private view: BrowserViewState = { phase: 'idle' }
  private offs: Array<() => void> = []
  private gen = 0
  private input: BrowserInput | null = null
  private inputState: BrowserInputState = { waiting: 0, notSent: 0 }
  private lastSeq = 0
  /** The newest frame that is waiting while another is drawn (older ones are skipped; the credit covers them). */
  private waiting: FrameIn | null = null
  private drawing = false
  private openingLost = 0

  constructor(private d: BrowserSessionDeps) {}

  get id(): string | null {
    return this.viewId
  }

  private set(v: BrowserViewState) {
    this.view = v
    this.d.onView(v)
  }
  private setInput(s: BrowserInputState) {
    this.inputState = s
    this.d.onInput?.(s)
  }

  /** The owner opened the panel, or tapped Open again: one open, one view. `maxW` and `maxH` are the box the picture is shown in. */
  async start(maxW: number, maxH: number): Promise<void> {
    if (this.view.phase === 'opening' || this.view.phase === 'watching') return
    const browser = this.d.client.browser
    const viewId = `bv_${newUlid()}`
    const gen = ++this.gen
    this.teardown()
    this.viewId = viewId
    this.lastSeq = 0
    this.waiting = null
    this.openingLost = 0
    this.input = null
    this.setInput({ waiting: 0, notSent: 0 })
    this.set({ phase: 'opening' })
    if (!browser) return this.fail(BROWSER_WORDS.needsUpdate)
    const client = this.d.client
    this.offs = [
      client.onFrame('browser.frame', (f) => f.view_id === viewId && this.onFrame(f)),
      client.onFrame('browser.tabs', (f) => f.view_id === viewId && this.onTabs(f.tabs)),
      client.onFrame('browser.closed', (f) => f.view_id === viewId && this.onClosed(f.why, f.reason)),
    ]
    try {
      await browser.open({ viewId, maxW: openSize(maxW), maxH: openSize(maxH) })
    } catch (e) {
      if (gen !== this.gen) return
      this.fail(openErrorWords(e))
    }
  }

  /** The owner pressed Close. */
  close(): void {
    const id = this.viewId
    this.gen++
    this.input?.stop()
    this.input = null
    this.teardown()
    if (id) void this.d.client.browser?.close(id).catch(() => {})
    this.viewId = null
    this.set({ phase: 'idle' })
  }

  /** Leaving the screen ends the view (the Mac is told). */
  dispose(): void {
    const id = this.viewId
    const live = this.view.phase === 'watching' || this.view.phase === 'opening'
    this.gen++
    this.input?.stop()
    this.input = null
    this.teardown()
    if (id && live) void this.d.client.browser?.close(id).catch(() => {})
    this.viewId = null
  }

  /** The page's connection went away: the relay closed the view with it. */
  connectionLost(): void {
    if (this.view.phase !== 'watching' && this.view.phase !== 'opening') return
    this.onClosed('socket_closed')
  }

  /** The owner did `ev`. False when it was not sent (nothing is kept). */
  act(ev: BrowserEv): boolean {
    if (this.view.phase === 'opening') {
      this.openingLost++
      this.setInput({ ...this.inputState, notSent: this.openingLost })
      return false
    }
    return this.view.phase === 'watching' ? (this.input?.push(ev) ?? false) : false
  }

  // ---- frames --------------------------------------------------------------------------------------------------------

  private onAnswered() {
    if (this.view.phase !== 'opening') return
    this.startInput()
    this.set({ phase: 'watching', url: '', title: '', tabs: [], w: 0, h: 0 })
  }

  private onTabs(tabs: BrowserTab[]) {
    this.onAnswered()
    const v = this.view
    if (v.phase !== 'watching') return
    const active = tabs.find((t) => t.active)
    this.set({ ...v, tabs, url: active?.url ?? v.url, title: active ? active.title : v.title })
  }

  private onFrame(f: FrameIn) {
    this.onAnswered()
    if (this.view.phase !== 'watching' || !(f.seq > this.lastSeq)) return
    this.lastSeq = f.seq
    this.waiting = f
    void this.drawLoop()
  }

  private async drawLoop() {
    if (this.drawing) return
    this.drawing = true
    const gen = this.gen
    try {
      for (let f = this.waiting; f; f = this.waiting) {
        this.waiting = null
        const bytes = f.jpeg ? b64urlDecode(f.jpeg) : new Uint8Array(0)
        const ok = bytes.length > 0 && bytes.length <= BROWSER_JPEG_MAX_BYTES
        if (ok) await this.d.sink.draw(bytes, f.w, f.h).catch(() => {})
        if (gen !== this.gen || !this.viewId || this.view.phase !== 'watching') return
        const v = this.view
        this.set({ ...v, url: f.url, title: f.title, ...(ok ? { w: f.w, h: f.h } : {}) })
        // the credit: this frame (and any older one that was skipped) is done with
        this.d.client.browser?.ack(this.viewId, f.seq)
      }
    } finally {
      this.drawing = false
    }
  }

  private onClosed(why: string, reason?: string) {
    if (this.view.phase === 'ended' || this.view.phase === 'idle') return
    // a Mac that closed on a missing number right after the relay held one back closed over the speed
    const words = why === 'refused' && this.input?.slowed() ? BROWSER_WORDS.tooFast : closedWords(why, reason)
    const lost = this.stopInput()
    this.teardown()
    this.viewId = null
    this.gen++
    this.set({ phase: 'ended', words: [words, notSentWords(lost.notSent)].filter(Boolean).join(' ') })
  }

  private fail(words: string) {
    this.stopInput()
    this.teardown()
    this.viewId = null
    this.set({ phase: 'ended', words })
  }

  private startInput() {
    const browser = this.d.client.browser
    const viewId = this.viewId
    if (!browser || !viewId) return
    this.input = new BrowserInput(
      {
        send: (n, ev, hooks) => browser.input(viewId, n, ev, hooks),
        onState: (s) => this.setInput(s),
        onBroken: (code) => this.onBroken(code === 'rate_limited' ? BROWSER_WORDS.tooFast : BROWSER_WORDS.outOfStep),
        now: () => (this.d.now ?? Date.now)(),
        setTimer: (f, ms) => setTimeout(f, ms),
        clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
      this.openingLost,
    )
  }

  /** A refused input that cannot go again: the view is out of step with the Mac, so it ends and the Mac is told. */
  private onBroken(words: string) {
    const id = this.viewId
    this.gen++
    const lost = this.inputState
    this.teardown()
    if (id) void this.d.client.browser?.close(id).catch(() => {})
    this.viewId = null
    this.input = null
    this.set({ phase: 'ended', words: [words, notSentWords(lost.notSent)].filter(Boolean).join(' ') })
  }

  private stopInput(): BrowserInputState {
    this.input?.stop()
    this.input = null
    return this.inputState
  }

  private teardown() {
    for (const o of this.offs) o()
    this.offs = []
    this.waiting = null
  }
}

function openErrorWords(e: unknown): string {
  if (e instanceof TalosClientError) {
    if (e.code === 'mac_offline')
      return e.message === 'Your Mac did not answer.' ? BROWSER_WORDS.noAnswer : BROWSER_WORDS.macAway
    if (e.code === 'device_not_pinned') return BROWSER_WORDS.unpinned
    if (e.code === 'rate_limited' || e.code === 'stale') return closedWords('refused')
    return e.message
  }
  return BROWSER_WORDS.loadFailed
}
