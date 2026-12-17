// The browser panel's stream through the relay (docs/PROTOCOL.md, "The browser stream"): the owner watches, and drives, the agent's
// Chrome from the web or the phone. Copied closely from term.ts. Like it, nothing here is ever stored: no appendEvent, no outbox
// row, no push, no `relay.seq`, no seen id, and nothing is re-sent when the Mac says hello again. One `view_id` is bound to one
// app socket and the one device behind it, from the signed `browser.open` until the view ends; what the Mac sends for an id goes to
// that socket and no other.
//
// Flow control. The Mac may have BROWSER_WINDOW_FRAMES pictures or BROWSER_WINDOW_BYTES not yet acked per view. The relay checks the
// same window on what it forwards, and the socket's own backlog. Unlike the terminal there is nothing to resume by: a picture
// skipped is a picture the next one replaces, so a view over the window, or on a socket with more than BROWSER_SOCKET_BUFFER_MAX
// bytes waiting, ENDS: the page gets `browser.closed{why:'lag'}` and so does the Mac (the relay cannot sign a `browser.close`).
import {
  BROWSER_INPUT_MAX_AGE_MS,
  BROWSER_INPUT_PER_S,
  BROWSER_MAX_OPEN,
  BROWSER_OPEN_MAX_AGE_MS,
  BROWSER_SOCKET_BUFFER_MAX,
  BROWSER_VIEW_FEATURE,
  BROWSER_WINDOW_BYTES,
  BROWSER_WINDOW_FRAMES,
} from '@talos-app/protocol'
import type { Clock, Logger } from '../services.ts'
import { mkFrame } from './util.ts'

export interface BrowserHost {
  clock: Clock
  log: Logger
  bridgeOnline(): boolean
  /** The live Mac lists this feature in its hello. */
  bridgeHas(feature: string): boolean
  sendBridge(raw: Record<string, unknown>): void
  /** Sends to one authed app socket; false when it is gone. */
  sendToApp(socketId: string, raw: Record<string, unknown>): boolean
  appError(socketId: string, code: string, message: string, ref: string): void
  /** Bytes the socket has queued and not yet written; 0 when the socket cannot say. */
  buffered(socketId: string): number
}

type Sub = {
  socketId: string
  /** The device behind the socket when the view was opened: the only device that may close it or type into it. */
  deviceId: string
  /** The open frame's id, so a Mac `error{ref}` about it reaches the asker and frees the place. */
  openFrameId: string
  /** The Mac has said something for this view (a picture, the tabs, a close or an error): the open was answered. */
  answered: boolean
  /** The limit on the Mac's first answer; cleared when the view is answered or ends. */
  answerTimer: unknown
  /** Pictures forwarded and not yet acked: their `seq` and raw size. */
  inflight: Array<{ seq: number; bytes: number }>
}

/**
 * How long a forwarded open may wait for the Mac's first word (a picture, `browser.tabs`, `browser.closed` or `error{ref}`). An open
 * the Mac drops without an answer would otherwise hold one of the BROWSER_MAX_OPEN places until the socket closed.
 */
export const BROWSER_OPEN_ANSWER_MS = 30_000

/** Frame ids remembered (so an error about one reaches the asker and is never stored): bounded, aged out with the open window. */
export const BROWSER_REMEMBERED_MAX = 4096

/** The raw length of a base64url string with no padding. */
const rawLen = (chars: number): number => Math.floor((chars * 3) / 4)

export class BrowserRouter {
  private subs = new Map<string, Sub>()
  /** Every open, close and input id this relay passed to the Mac, with its socket. Oldest first. */
  private forwarded = new Map<string, { socketId: string; at: number }>()
  /** When each socket's last input frames were accepted (a sliding second), for the per-second limit. */
  private inputTimes = new Map<string, number[]>()

  constructor(private h: BrowserHost) {}

  /** Views open now (tests, and the limit). */
  count(): number {
    return this.subs.size
  }

  private closedTo(socketId: string, viewId: string, why: string): void {
    this.h.sendToApp(socketId, mkFrame(this.h.clock, 'browser.closed', { view_id: viewId, why }))
  }

  /** True when `ts` is within `maxMs` of now, either way. */
  private fresh(ts: string, maxMs: number): boolean {
    const t = Date.parse(ts)
    return Number.isFinite(t) && Math.abs(this.h.clock.now() - t) <= maxMs
  }

  private remember(frameId: string, socketId: string): void {
    const now = this.h.clock.now()
    for (const [id, f] of this.forwarded) {
      if (now - f.at <= BROWSER_OPEN_MAX_AGE_MS && this.forwarded.size < BROWSER_REMEMBERED_MAX) break // oldest first
      this.forwarded.delete(id)
    }
    this.forwarded.set(frameId, { socketId, at: now })
  }

  /** `browser.open`, `browser.close` or `browser.input` from an app socket whose device the hub has checked against `device_id`. */
  onApp(
    socketId: string,
    deviceId: string,
    frame: { id: string; type: string; view_id: string; ts: string },
    raw: Record<string, unknown>,
  ): void {
    const h = this.h
    const sub = this.subs.get(frame.view_id)
    if (frame.type === 'browser.open') {
      this.open(socketId, deviceId, frame, raw)
      return
    }
    // close and input act only on a view this very socket opened, signed by the device that opened it
    if (!sub || sub.socketId !== socketId || sub.deviceId !== deviceId) {
      h.appError(socketId, 'bad_frame', 'that browser is not open on this connection', frame.id)
      return
    }
    if (!h.bridgeOnline()) {
      this.end(frame.view_id, 'gone', false)
      return
    }
    if (frame.type === 'browser.close') {
      this.remember(frame.id, socketId)
      h.sendBridge(raw)
      this.drop(frame.view_id)
      return
    }
    if (!this.fresh(frame.ts, BROWSER_INPUT_MAX_AGE_MS)) {
      h.appError(socketId, 'bad_frame', 'that input is too old or dated ahead', frame.id)
      return
    }
    const now = h.clock.now()
    const times = (this.inputTimes.get(socketId) ?? []).filter((t) => now - t < 1000)
    if (times.length >= BROWSER_INPUT_PER_S) {
      this.inputTimes.set(socketId, times)
      h.appError(socketId, 'rate_limited', 'too many clicks and keys; slow down', frame.id)
      return
    }
    times.push(now)
    this.inputTimes.set(socketId, times)
    this.remember(frame.id, socketId)
    h.sendBridge(raw)
  }

  private open(
    socketId: string,
    deviceId: string,
    frame: { id: string; view_id: string; ts: string },
    raw: Record<string, unknown>,
  ) {
    const h = this.h
    if (!h.bridgeOnline()) return h.appError(socketId, 'mac_offline', 'your Mac is offline', frame.id)
    if (this.subs.has(frame.view_id)) return h.appError(socketId, 'bad_frame', 'that browser id is in use', frame.id)
    if (
      !h.bridgeHas(BROWSER_VIEW_FEATURE) ||
      !this.fresh(frame.ts, BROWSER_OPEN_MAX_AGE_MS) ||
      this.subs.size >= BROWSER_MAX_OPEN
    )
      return this.closedTo(socketId, frame.view_id, 'refused')
    const sub: Sub = { socketId, deviceId, openFrameId: frame.id, answered: false, answerTimer: null, inflight: [] }
    this.subs.set(frame.view_id, sub)
    sub.answerTimer = h.clock.setTimeout(() => this.unanswered(frame.view_id, sub), BROWSER_OPEN_ANSWER_MS)
    this.remember(frame.id, socketId)
    h.sendBridge(raw)
  }

  /** The Mac said nothing to an open within the limit: the place is freed, the page hears `refused`, the Mac that the viewer is gone. */
  private unanswered(viewId: string, sub: Sub): void {
    if (this.subs.get(viewId) !== sub || sub.answered) return
    this.end(viewId, 'refused', true)
  }

  /** Ends the relay's record of a view (and its answer timer). */
  private drop(viewId: string): void {
    const sub = this.subs.get(viewId)
    if (sub?.answerTimer != null) this.h.clock.clearTimeout(sub.answerTimer)
    this.subs.delete(viewId)
  }

  private answer(sub: Sub): void {
    sub.answered = true
    if (sub.answerTimer != null) this.h.clock.clearTimeout(sub.answerTimer)
    sub.answerTimer = null
  }

  /** The page's credit: only from the socket the view is bound to; passed on to the Mac as it came. */
  onAck(socketId: string, frame: { view_id: string; upto: number }, raw: Record<string, unknown>): void {
    const sub = this.subs.get(frame.view_id)
    if (!sub || sub.socketId !== socketId || !this.h.bridgeOnline()) return
    sub.inflight = sub.inflight.filter((p) => p.seq > frame.upto)
    this.h.sendBridge(raw)
  }

  /** `browser.frame`, `browser.tabs`, `browser.install` or `browser.closed` from the Mac: only to the socket the id is bound to. */
  onBridge(frame: { type: string; view_id: string; seq?: number; jpeg?: string }, raw: Record<string, unknown>): void {
    const sub = this.subs.get(frame.view_id)
    if (!sub) return // an id nobody opened here, or one already ended: dropped
    const h = this.h
    this.answer(sub)
    if (frame.type === 'browser.closed') {
      h.sendToApp(sub.socketId, raw)
      this.drop(frame.view_id)
      return
    }
    if (frame.type === 'browser.tabs' || frame.type === 'browser.install') {
      h.sendToApp(sub.socketId, raw) // no picture: no credit, no window
      return
    }
    const bytes = rawLen(frame.jpeg?.length ?? 0)
    const unacked = sub.inflight.reduce((n, p) => n + p.bytes, 0)
    if (
      h.buffered(sub.socketId) > BROWSER_SOCKET_BUFFER_MAX ||
      sub.inflight.length >= BROWSER_WINDOW_FRAMES ||
      unacked + bytes > BROWSER_WINDOW_BYTES
    ) {
      this.end(frame.view_id, 'lag', true)
      return
    }
    if (!h.sendToApp(sub.socketId, raw)) return
    sub.inflight.push({ seq: frame.seq ?? 0, bytes })
  }

  /** `error{ref}` from the Mac for an open, close or input of ours: to the asker, never stored. True when the ref was ours. */
  onError(ref: string, raw: Record<string, unknown>): boolean {
    for (const [id, sub] of this.subs) {
      if (sub.openFrameId !== ref) continue
      this.h.sendToApp(sub.socketId, raw) // the open was refused: the asker hears it, and the place is free again
      this.drop(id)
      this.forwarded.delete(ref)
      return true
    }
    const f = this.forwarded.get(ref)
    if (!f) return false
    this.forwarded.delete(ref)
    if (this.h.clock.now() - f.at > BROWSER_OPEN_MAX_AGE_MS) return false // forgotten: an old ref is the ordinary path again
    this.h.sendToApp(f.socketId, raw) // false when the socket is gone: dropped
    return true
  }

  /** A socket closed: its views end, and the Mac is told the viewer is gone. */
  dropSocket(socketId: string): void {
    this.inputTimes.delete(socketId)
    for (const [id, sub] of [...this.subs]) {
      if (sub.socketId !== socketId) continue
      this.drop(id)
      if (this.h.bridgeOnline())
        this.h.sendBridge(mkFrame(this.h.clock, 'browser.closed', { view_id: id, why: 'gone' }))
    }
  }

  /** The Mac went away: every view ends, and each socket is told. Nothing is kept for the next hello. */
  bridgeGone(): void {
    for (const id of [...this.subs.keys()]) this.end(id, 'gone', false)
  }

  private end(viewId: string, why: 'lag' | 'gone' | 'refused', tellMac: boolean): void {
    const sub = this.subs.get(viewId)
    if (!sub) return
    this.drop(viewId)
    this.closedTo(sub.socketId, viewId, why)
    if (tellMac && this.h.bridgeOnline())
      this.h.sendBridge(mkFrame(this.h.clock, 'browser.closed', { view_id: viewId, why }))
  }
}
