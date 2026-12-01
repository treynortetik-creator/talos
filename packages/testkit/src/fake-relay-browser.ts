// FakeRelay's browser views (the real relay's core/browser.ts): view_id -> the one app socket it is bound to. Never stored or
// replayed. It refuses what the real routing refuses: an open needs the Mac and its `browser-view/1`, a free id and one of the
// places; close and input act only from the opening socket (a stranger is answered bad_frame, a stranger's credit is dropped);
// input above the rate is rate_limited; a view over the credit window, or on a backed-up socket, ends `lag` on both sides; an
// open the Mac does not answer in time ends `refused`; a Mac's error about an open frees its place; and each side hears that
// the other has gone. Not kept: the age check on a signed open or input (a test's fixtures carry old times).
import {
  BROWSER_INPUT_PER_S,
  BROWSER_MAX_OPEN,
  BROWSER_SOCKET_BUFFER_MAX,
  BROWSER_VIEW_FEATURE,
  BROWSER_WINDOW_BYTES,
  BROWSER_WINDOW_FRAMES,
} from '@talos-app/protocol'
import type { WebSocket } from 'ws'
import type { FakeRelayOptions } from './fake-relay-shared.ts'
import { mkFrame } from './frame-utils.ts'

/** The real relay's limit on the Mac's first word about an open (`BROWSER_OPEN_ANSWER_MS`). */
const ANSWER_MS = 30_000

/** The part of FakeRelay the views use. */
type Relay = {
  readonly bridgeConnected: boolean
  readonly bridgeFeatures: readonly string[]
  sendTo(ws: WebSocket, dir: 'to_app', f: Record<string, unknown>): void
  sendToBridge(f: Record<string, unknown>, opts: { durable: boolean }): void
}
type Wire = { type: string; id?: string; view_id?: string; upto?: number; seq?: number; jpeg?: string }
type View = {
  sock: WebSocket
  openFrameId: string
  timer: ReturnType<typeof setTimeout> | undefined
  inflight: Array<{ seq: number; bytes: number }>
}

export class FakeBrowserViews {
  private views = new Map<string, View>()
  /** Every open, close and input id passed to the Mac, with its socket: where the Mac's error about it goes. */
  private forwarded = new Map<string, WebSocket>()
  private inputTimes = new WeakMap<WebSocket, number[]>()
  constructor(
    private relay: Relay,
    private opts: Pick<FakeRelayOptions, 'now' | 'browserAnswerMs'> = {},
  ) {}

  /** browser.open, .close, .input or .ack from an app socket. */
  fromApp(sock: WebSocket, frame: Wire, raw: Record<string, unknown>): void {
    const id = frame.view_id as string
    const view = this.views.get(id)
    if (frame.type === 'browser.ack') {
      if (view?.sock !== sock || !this.relay.bridgeConnected) return
      view.inflight = view.inflight.filter((p) => p.seq > (frame.upto as number))
      return void this.relay.sendToBridge(raw, { durable: false })
    }
    const err = (code: string, message: string) =>
      this.relay.sendTo(sock, 'to_app', mkFrame('error', { ref: frame.id, code, message }))
    if (frame.type === 'browser.open') {
      if (!this.relay.bridgeConnected) return void err('mac_offline', 'your Mac is offline')
      if (view) return void err('bad_frame', 'that browser id is in use')
      if (!this.relay.bridgeFeatures.includes(BROWSER_VIEW_FEATURE) || this.views.size >= BROWSER_MAX_OPEN)
        return void this.closedTo(sock, id, 'refused')
      const timer = setTimeout(() => this.end(id, 'refused', true), this.opts.browserAnswerMs ?? ANSWER_MS)
      this.views.set(id, { sock, openFrameId: frame.id as string, timer, inflight: [] })
    } else {
      if (view?.sock !== sock) return void err('bad_frame', 'not open here')
      if (!this.relay.bridgeConnected) return void this.end(id, 'gone', false)
      if (frame.type === 'browser.input') {
        const now = (this.opts.now ?? Date.now)()
        const times = (this.inputTimes.get(sock) ?? []).filter((at) => now - at < 1000)
        this.inputTimes.set(sock, times)
        if (times.length >= BROWSER_INPUT_PER_S) return void err('rate_limited', 'too many clicks and keys; slow down')
        times.push(now)
      } else this.drop(id)
    }
    this.forwarded.set(frame.id as string, sock)
    this.relay.sendToBridge(raw, { durable: false })
  }

  /** browser.frame, .tabs or .closed from the Mac. */
  fromMac(frame: Wire, raw: Record<string, unknown>): void {
    const id = frame.view_id as string
    const view = this.views.get(id)
    if (!view) return // an id nobody opened, or one already ended: dropped
    clearTimeout(view.timer)
    if (frame.type === 'browser.closed') this.drop(id)
    if (frame.type !== 'browser.frame') return void this.relay.sendTo(view.sock, 'to_app', raw)
    const bytes = Math.floor(((frame.jpeg?.length ?? 0) * 3) / 4)
    const unacked = view.inflight.reduce((n, p) => n + p.bytes, 0)
    if (
      view.sock.bufferedAmount > BROWSER_SOCKET_BUFFER_MAX ||
      view.inflight.length >= BROWSER_WINDOW_FRAMES ||
      unacked + bytes > BROWSER_WINDOW_BYTES
    )
      return void this.end(id, 'lag', true)
    this.relay.sendTo(view.sock, 'to_app', raw)
    view.inflight.push({ seq: frame.seq ?? 0, bytes })
  }

  /** An `error{ref}` from the Mac about an open, close or input: to the asker. True when the ref was one of these. */
  onError(ref: string, raw: Record<string, unknown>): boolean {
    for (const [id, view] of this.views) if (view.openFrameId === ref) this.drop(id)
    const sock = this.forwarded.get(ref)
    if (!sock) return false
    this.forwarded.delete(ref)
    this.relay.sendTo(sock, 'to_app', raw)
    return true
  }

  /** An app socket closed: its views end, and the Mac is told the viewer is gone. */
  dropSocket(sock: WebSocket): void {
    for (const [id, view] of [...this.views]) {
      if (view.sock !== sock) continue
      this.drop(id)
      if (this.relay.bridgeConnected)
        this.relay.sendToBridge(mkFrame('browser.closed', { view_id: id, why: 'gone' }), { durable: false })
    }
  }

  /** The Mac went away: every view ends, and each socket is told. */
  bridgeGone(): void {
    for (const id of [...this.views.keys()]) this.end(id, 'gone', false)
  }

  /** The relay is stopping: no answer limit is left running. */
  stop(): void {
    for (const id of [...this.views.keys()]) this.drop(id)
  }

  private drop(viewId: string): void {
    clearTimeout(this.views.get(viewId)?.timer)
    this.views.delete(viewId)
  }

  private closedTo(sock: WebSocket, viewId: string, why: string): void {
    this.relay.sendTo(sock, 'to_app', mkFrame('browser.closed', { view_id: viewId, why }))
  }

  private end(viewId: string, why: 'lag' | 'gone' | 'refused', tellMac: boolean): void {
    const view = this.views.get(viewId)
    if (!view) return
    this.drop(viewId)
    this.closedTo(view.sock, viewId, why)
    if (tellMac && this.relay.bridgeConnected)
      this.relay.sendToBridge(mkFrame('browser.closed', { view_id: viewId, why }), { durable: false })
  }
}
