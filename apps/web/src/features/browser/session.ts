// One view of the agent's browser: opens it (one open, one new view_id, signed), draws what the Mac sends, credits every frame
// drawn, follows the tabs, and ends it. It owns no screen: `FrameSink` is where a picture goes (a canvas in the page, a fake in tests).
// What the owner does goes through `act()` into input.ts (at most once, never re-sent). Frames are never stored: only the latest
// one is held while it waits its turn to be drawn, and it is dropped the moment it is drawn.
//
// The Mac has no separate "opened" frame: the view is open when its first `browser.frame` or `browser.tabs` arrives. A view that
// ends is over. The screen can open a new view when the Mac reconnects. When the Mac says its browser is down, the session
// asks again now and then, keeping the words it shows until it opens.
import {
  BROWSER_JPEG_MAX_BYTES,
  BROWSER_SIZE_MAX,
  BROWSER_WINDOW_FRAMES,
  b64urlDecode,
  type FrameOf,
  newUlid,
} from '@talos-app/protocol'
import { type TalosClient, TalosClientError } from '../../lib/client.ts'
import { HeldKeys, keyId } from './heldKeys.ts'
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
  /** The Mac is installing the browser for this view: it opens by itself when that is done. */
  | { phase: 'installing'; pct: number }
  | { phase: 'ended'; words: string; installMb?: number; resumeOnReturn?: true }

type FrameIn = FrameOf<'browser.frame'>

/** How long a frame that failed to draw waits before it is tried again. */
export const REDRAW_MS = 1000
/** How soon the page asks again for a browser that was not running, for the first AGAIN_SOON times; then every AGAIN_SLOW_MS. */
export const AGAIN_MS = 5000
export const AGAIN_SLOW_MS = 30_000
const AGAIN_SOON = 12
/** The longest a close waits for the keyups that go before it. */
const KEYS_WAIT_MS = 2000

/** The area an open asks for: whole pixels, at least 1, at most what the protocol takes. */
const openSize = (n: number) => Math.min(BROWSER_SIZE_MAX, Math.max(1, Math.round(n)))

export type BrowserSessionDeps = {
  client: TalosClient
  sink: FrameSink
  onView(v: BrowserViewState): void
  onInput?(s: BrowserInputState): void
  /** The box to ask again for a browser that was not running with, or null while the page may not (hidden, offline). Absent: never. */
  againBox?(): { maxW: number; maxH: number } | null
  now?: () => number
  /** The timers (injected so a test can move them); default setTimeout and clearTimeout. */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

export class BrowserSession {
  private viewId: string | null = null
  private view: BrowserViewState = { phase: 'idle' }
  private offs: Array<() => void> = []
  private gen = 0
  private input: BrowserInput | null = null
  private inputState: BrowserInputState = { waiting: 0, notSent: 0 }
  private lastSeq = 0
  private lastDrawnSeq = 0
  /** The newest frame that is waiting while another is drawn (older ones are skipped; the credit covers them). */
  private waiting: FrameIn | null = null
  private drawing = false
  private openingLost = 0
  /** The Mac's offer for this view (`browser.install` with `installable_mb`, sent ahead of its close): about this many MB. */
  private offerMb: number | undefined
  /** The keys sent down and not yet up. */
  private held = new HeldKeys()
  /** The newest frame that could not be decoded, tried again every REDRAW_MS until it is drawn, replaced or the view ends. */
  private failed: FrameIn | null = null
  private redraw: unknown = null
  /** The closes of views the owner ended that are still letting go of their keys: an open waits for every one of them. */
  private leaving = new Set<Promise<void>>()
  /** Whether this window contains a frame that was empty or too big to retry. */
  private sawUnusable = false
  /** The tab of the picture last drawn, and the tab strip as the Mac last said it. */
  private drawnTab: string | null = null
  private drawnPage = { url: '', title: '' }
  private strip: BrowserTab[] = []
  /** An open the page sent by itself is unanswered: the screen still shows why the last view ended. */
  private quiet = false
  private again: unknown = null
  private asked = 0

  constructor(private d: BrowserSessionDeps) {}

  get picture() {
    return { seq: this.lastDrawnSeq, tab: this.drawnTab, ...this.drawnPage }
  }

  get receivedSeq(): number {
    return this.lastSeq
  }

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
  async start(maxW: number, maxH: number, install = false): Promise<void> {
    if (this.view.phase === 'opening' || this.view.phase === 'watching' || this.view.phase === 'installing') return
    this.asked = 0
    if (this.quiet) {
      // the page is asking already: that view is the owner's now, not a second one beside it
      this.quiet = false
      this.openingLost = 0
      this.setInput({ waiting: 0, notSent: 0 })
      this.set({ phase: 'opening' })
      return
    }
    return this.begin(maxW, maxH, install, false)
  }

  /** The Mac's browser was not running: asks again in a while. */
  private askLater(ms = this.asked < AGAIN_SOON ? AGAIN_MS : AGAIN_SLOW_MS): void {
    if (!this.d.againBox) return
    this.clear(this.again)
    this.again = this.timer(() => {
      this.again = null
      const box = this.d.againBox?.()
      if (!box) return this.askLater(AGAIN_MS)
      this.asked++
      void this.begin(box.maxW, box.maxH, false, true)
    }, ms)
  }

  /** One open, one new view. `quiet`: the page's own ask, which changes nothing on the screen until it is answered. */
  private async begin(maxW: number, maxH: number, install: boolean, quiet: boolean): Promise<void> {
    const browser = this.d.client.browser
    const viewId = `bv_${newUlid()}`
    const gen = ++this.gen
    this.teardown()
    this.viewId = viewId
    this.lastSeq = 0
    this.waiting = null
    // what the ended view did not send is still said while the page asks, and by the view that opens
    this.openingLost = quiet ? this.inputState.notSent : 0
    this.offerMb = undefined
    this.input = null
    this.quiet = quiet
    this.setInput({ waiting: 0, notSent: this.openingLost })
    if (!quiet) this.set({ phase: 'opening' })
    if (!browser) return this.fail(BROWSER_WORDS.needsUpdate)
    const client = this.d.client
    this.offs = [
      client.onFrame('browser.frame', (f) => f.view_id === viewId && this.onFrame(f)),
      client.onFrame('browser.tabs', (f) => f.view_id === viewId && !f.point && this.onTabs(f.tabs)),
      client.onFrame('browser.install', (f) => f.view_id === viewId && this.onInstall(f.pct, f.installable_mb)),
      client.onFrame('browser.closed', (f) => f.view_id === viewId && this.onClosed(f.why, f.reason, this.offerMb)),
    ]
    try {
      if (this.leaving.size > 0) {
        await Promise.all(this.leaving)
        if (gen !== this.gen) return
      }
      await browser.open({
        viewId,
        maxW: openSize(maxW),
        maxH: openSize(maxH),
        ...(install ? { install: true as const } : {}),
      })
    } catch (e) {
      if (gen !== this.gen) return
      if (!this.quiet) {
        const words = openErrorWords(e)
        return this.fail(words, words === BROWSER_WORDS.macAway)
      }
      // no answer says nothing new about the browser: the words stay, and a late view is not left open at the Mac
      this.teardown()
      this.viewId = null
      void browser.close(viewId).catch(() => {})
      this.askLater()
    }
  }

  /** The owner pressed Close. */
  close(): void {
    const id = this.viewId
    this.gen++
    this.finish(id, true)
    this.teardown()
    this.viewId = null
    this.set({ phase: 'idle' })
  }

  /** Leaving the screen ends the view (the Mac is told). */
  dispose(): void {
    const id = this.viewId
    const live =
      this.quiet || this.view.phase === 'watching' || this.view.phase === 'opening' || this.view.phase === 'installing'
    this.gen++
    this.finish(id, live)
    this.teardown()
    this.viewId = null
  }

  /**
   * The owner ends the view (Close, or leaving the screen): the keys still down are let go first, and the Mac is told after they
   * have gone out, so the close cannot overtake them. A close the keys do not wait for (nothing down, or a quiet link) goes at once.
   */
  private finish(id: string | null, tell: boolean) {
    const input = this.input
    this.input = null
    if (this.view.phase === 'watching' && input) {
      // what waited before the close is not replayed: only waiting keyups stay, then the keys still down come up, ahead of them
      for (const ev of input.dropWaiting((ev) => ev.type === 'key' && !ev.down))
        if (ev.type === 'key') this.held.unsent(keyId(ev)) // a keydown that never left is not down at the Mac
      input.pushFirst(this.held.release())
    }
    this.held.clear()
    // a new view waits for this one's close to be sent, so the relay has its place back when the open arrives
    // each close is its own wait, kept until its close is sent: a later close never lets an earlier one's wait go
    let leaveDone = () => {}
    const leaving = new Promise<void>((resolve) => {
      leaveDone = resolve
    })
    this.leaving.add(leaving)
    const bye = (sendClose: boolean) => {
      input?.stop()
      if (id && sendClose) void this.d.client.browser?.close(id).catch(() => {})
      this.leaving.delete(leaving)
      leaveDone()
    }
    if (!input || input.isIdle()) return bye(tell)
    let done = false
    const once = (sendClose: boolean) => {
      if (done) return
      done = true
      this.clear(limit)
      off()
      bye(sendClose)
    }
    // a link that never answers must not keep the view open for good
    const limit = this.timer(() => once(tell), KEYS_WAIT_MS)
    // Keep hearing about this view while its keyups drain, even after the screen has stopped watching it.
    const off = this.d.client.onFrame('browser.closed', (frame) => {
      if (frame.view_id === id) once(false)
    })
    void input.settled().then(() => once(tell))
  }

  private timer(fn: () => void, ms: number): unknown {
    return (this.d.setTimer ?? setTimeout)(fn, ms)
  }
  private clear(t: unknown) {
    if (t !== null) (this.d.clearTimer ?? ((x) => clearTimeout(x as ReturnType<typeof setTimeout>)))(t)
  }

  /** The page lost the keyboard (the stage blurred, the window did): every key still down comes up, once. */
  releaseKeys(): void {
    const input = this.input
    if (this.view.phase !== 'watching' || !input) {
      this.held.clear()
      return
    }
    for (const up of this.held.release()) input.push(up, 'over-cap')
  }

  /** The page's connection went away: the relay closed the view with it. */
  connectionLost(): void {
    if (this.view.phase !== 'watching' && this.view.phase !== 'opening' && this.view.phase !== 'installing') return
    this.onClosed('socket_closed')
  }

  /** The owner did `ev`. False when it was not sent (nothing is kept). */
  act(ev: BrowserEv): boolean {
    if (this.view.phase === 'opening') {
      this.openingLost++
      this.setInput({ ...this.inputState, notSent: this.openingLost })
      return false
    }
    if (this.view.phase !== 'watching' || !this.input) return false
    return ev.type === 'key' ? this.key(ev, this.input) : this.input.push(ev)
  }

  /** A key goes down and comes up once each: a keyup for a key not sent down (or already let go) is dropped. */
  private key(ev: Extract<BrowserEv, { type: 'key' }>, input: BrowserInput): boolean {
    const id = keyId(ev)
    if (ev.down) {
      const sent = input.push(ev)
      if (sent) this.held.press(ev)
      return sent
    }
    if (!this.held.has(id)) return false
    // a Mac swallows the keyups of other keys while Cmd is held: when Cmd comes up, the other keys (not a modifier still held) come up first
    if (ev.key === 'Meta') for (const up of this.held.release({ keep: id, plainOnly: true })) input.push(up, 'over-cap')
    const sent = input.push(ev)
    if (sent) this.held.lift(id)
    return sent
  }

  // ---- frames --------------------------------------------------------------------------------------------------------

  /** The Mac is installing the browser: the percent so far. The view opens by itself when its first picture or tab arrives. */
  private onInstall(pct: number, offerMb?: number) {
    // the offer is a hint for the close that follows, not progress
    if (offerMb !== undefined) {
      this.offerMb = offerMb
      return
    }
    if (this.view.phase !== 'opening' && this.view.phase !== 'installing') return
    this.set({ phase: 'installing', pct })
  }

  private onAnswered() {
    if (this.view.phase !== 'opening' && this.view.phase !== 'installing' && !this.quiet) return
    this.quiet = false
    this.asked = 0
    this.startInput()
    this.set({ phase: 'watching', url: '', title: '', tabs: [], w: 0, h: 0 })
  }

  private onTabs(tabs: BrowserTab[]) {
    this.onAnswered()
    const v = this.view
    if (v.phase !== 'watching') return
    this.strip = tabs
    const active = tabs.find((t) => t.active)
    // The address and title follow the picture drawn, never ahead of it: a tab the Mac moved to but whose picture is not drawn yet
    // changes neither (the owner's clicks are aimed at the drawn one). The strip's active mark follows the drawn tab the same way.
    const ahead = active !== undefined && this.drawnTab !== null && active.tab_id !== this.drawnTab
    this.set({
      ...v,
      tabs: this.marked(),
      url: active && !ahead ? active.url : v.url,
      title: active && !ahead ? active.title : v.title,
    })
  }

  /** The strip with its active mark on the tab of the picture drawn (the Mac's own mark until one is drawn). */
  private marked(): BrowserTab[] {
    const at = this.drawnTab
    return at === null || !this.strip.some((t) => t.tab_id === at)
      ? this.strip
      : this.strip.map((t) => ({ ...t, active: t.tab_id === at }))
  }

  private onFrame(f: FrameIn) {
    this.onAnswered()
    if (this.view.phase !== 'watching' || !(f.seq > this.lastSeq)) return
    this.lastSeq = f.seq
    this.waiting = f
    void this.drawLoop()
  }

  /** Draws `f`: 'drawn' once it is on screen, 'unusable' when it is empty or too big (trying again cannot help), else 'failed'. */
  private async draw(f: FrameIn): Promise<'drawn' | 'unusable' | 'failed'> {
    const bytes = f.jpeg ? b64urlDecode(f.jpeg) : new Uint8Array(0)
    if (bytes.length === 0 || bytes.length > BROWSER_JPEG_MAX_BYTES) return 'unusable'
    return this.d.sink.draw(bytes, f.w, f.h).then(
      () => 'drawn' as const,
      () => 'failed' as const,
    )
  }

  private async drawLoop(retrying?: FrameIn) {
    if (this.drawing) return
    this.drawing = true
    const gen = this.gen
    const over = () => gen !== this.gen || !this.viewId || this.view.phase !== 'watching'
    try {
      for (let f = this.waiting; f; f = this.waiting) {
        this.waiting = null
        this.dropRedraw()
        let got = await this.draw(f)
        if (over()) return
        // A new frame gets one immediate retry. A timed retry gets one decode per interval.
        if (got === 'failed' && f !== retrying && this.waiting === null) {
          got = await this.draw(f)
          if (over()) return
        }
        if (got === 'drawn') {
          this.lastDrawnSeq = f.seq
          this.sawUnusable = false
          this.drawnTab = f.tab_id
          this.drawnPage = { url: f.url, title: f.title }
          const v = this.view as Extract<BrowserViewState, { phase: 'watching' }>
          this.set({ ...v, url: f.url, title: f.title, w: f.w, h: f.h, tabs: this.marked() })
          // the credit: this frame (and any older one that was skipped or not drawn) is done with
          this.d.client.browser?.ack(this.viewId as string, f.seq)
          continue
        }
        // A frame that was not drawn moves nothing the owner sees (the size clicks are scaled by, the address, the title) and is NOT
        // acked: the bridge aims clicks by the pictures it knows were drawn, so an ack here would make it aim by one that was not.
        if (got === 'unusable') this.sawUnusable = true
        // Empty or oversized frames and failed decodes both keep their credit until a newer frame draws.
        // If that window is full and nothing newer is waiting, end the view instead of leaving a frozen picture.
        if (this.sawUnusable && f.seq - this.lastDrawnSeq >= BROWSER_WINDOW_FRAMES && this.waiting === null)
          return this.onBroken(BROWSER_WORDS.unusable)
        if (got === 'unusable') continue
        // a decoder that failed (twice): the newest such frame is tried again until it draws, a newer frame replaces it, or the view ends
        if (this.waiting === null) {
          this.failed = f
          this.redraw = this.timer(() => {
            this.redraw = null
            const again = this.failed
            this.failed = null
            if (!again || this.waiting || this.view.phase !== 'watching') return
            this.waiting = again
            void this.drawLoop(again)
          }, REDRAW_MS)
        }
      }
    } finally {
      this.drawing = false
      // A new view may have queued a frame while the old view was still decoding.
      if (this.waiting && this.view.phase === 'watching') void this.drawLoop()
    }
  }

  private dropRedraw() {
    this.clear(this.redraw)
    this.redraw = null
    this.failed = null
  }

  private onClosed(why: string, reason?: string, installableMb?: number) {
    if ((this.view.phase === 'ended' && !this.quiet) || this.view.phase === 'idle') return
    // a Mac that closed on a missing number right after the relay held one back closed over the speed
    const words =
      why === 'refused' && this.input?.slowed() ? BROWSER_WORDS.tooFast : closedWords(why, reason, installableMb)
    const lost = this.stopInput()
    this.teardown()
    this.viewId = null
    this.gen++
    this.set({
      phase: 'ended',
      words: [words, notSentWords(lost.notSent)].filter(Boolean).join(' '),
      ...((this.view.phase === 'watching' || this.view.phase === 'opening') &&
      !reason &&
      !installableMb &&
      (why === 'ended' || why === 'gone')
        ? { resumeOnReturn: true }
        : {}),
      ...(installableMb ? { installMb: installableMb } : {}),
    })
    // the Mac gives a reason only when it has no browser to show; one that must be installed first is the owner's to ask for
    if (reason && !installableMb) this.askLater()
  }

  private fail(words: string, resumeOnReturn = false) {
    this.stopInput()
    this.teardown()
    this.viewId = null
    this.set({ phase: 'ended', words, ...(resumeOnReturn ? { resumeOnReturn } : {}) })
  }

  private startInput() {
    const browser = this.d.client.browser
    const viewId = this.viewId
    if (!browser || !viewId) return
    // what an old input says after its view was closed (and another opened) is nobody's: only the current input is heard
    const input: BrowserInput = new BrowserInput(
      {
        send: (n, ev, hooks) => browser.input(viewId, n, ev, hooks),
        onState: (s) => {
          if (this.input === input) this.setInput(s)
        },
        onBroken: (code) => {
          if (this.input === input)
            this.onBroken(code === 'rate_limited' ? BROWSER_WORDS.tooFast : BROWSER_WORDS.outOfStep)
        },
        onDropped: (evs) => {
          if (this.input !== input) return
          // a key that never left is not down at the Mac (a down) or still down there (an up)
          for (const ev of evs)
            if (ev.type === 'key') {
              if (ev.down) this.held.unsent(keyId(ev))
              else this.held.press(ev)
            }
        },
        now: () => (this.d.now ?? Date.now)(),
        setTimer: (f, ms) => setTimeout(f, ms),
        clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
      this.openingLost,
    )
    this.input = input
  }

  /** A refused input that cannot go again: the view is out of step with the Mac, so it ends and the Mac is told. */
  private onBroken(words: string) {
    const id = this.viewId
    this.gen++
    const lost = this.inputState
    // through the same end as a Close: the keys still down come up, what waited is dropped, and the Mac is told after
    this.finish(id, true)
    this.teardown()
    this.viewId = null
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
    this.quiet = false
    this.clear(this.again)
    this.again = null
    this.waiting = null
    this.dropRedraw()
    this.lastDrawnSeq = 0
    this.sawUnusable = false
    this.drawnTab = null
    this.drawnPage = { url: '', title: '' }
    this.strip = []
    this.held.clear()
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
