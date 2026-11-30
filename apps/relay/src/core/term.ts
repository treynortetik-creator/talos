// The remote terminal's view through the relay (docs/PROTOCOL.md, "The terminal stream"). The owner watches the agent's tmux
// pane from the web or the phone (piece 2 adds typing: `term.input` below, owner-signed, for a view opened as tier 'type' only). Like ephemeral.ts nothing here is ever stored: no appendEvent, no outbox row, no
// push, no `relay.seq`, no seen id, and nothing is re-sent when the Mac says hello again. Unlike ephemeral.ts it is a
// subscription: one `term_id` is bound to one app socket and the one device behind it, from the signed `term.open` until the Mac
// ends it, the owner closes it, the socket closes or the Mac goes away. What the Mac sends for an id goes to that socket and
// no other.
//
// Flow control. The Mac keeps a credit window per viewer (8 frames or 64 KiB not yet acked) and never stops reading the pane. The
// relay checks the same window on what it forwards, and the socket's own backlog: a socket with more than 512 KiB waiting, or
// a Mac that sends past the window, gets `term.closed{why:'lag'}` once and no more output for that id until the page resumes by
// offset (`term.resume`). That socket only: the view stays open at the Mac, the pane and the other viewers are unaffected.
import {
  TERM_INPUT_PER_S,
  TERM_MAX_OPEN,
  TERM_OPEN_MAX_AGE_MS,
  TERM_SHELL_FEATURE,
  TERM_SHELL_MAX,
  TERM_SOCKET_BUFFER_MAX,
  TERM_TYPE_FEATURE,
  TERM_VIEW_FEATURE,
  TERM_WINDOW_BYTES,
  TERM_WINDOW_FRAMES,
} from '@talos-app/protocol'
import type { Clock, Logger } from '../services.ts'
import { mkFrame } from './util.ts'

export interface TermHost {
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
  /** The device behind the socket when the view was opened: the only device that may resume or close it. */
  deviceId: string
  /** The open frame's id, so a Mac `error{ref}` about it reaches the asker. */
  openFrameId: string
  /** 'view' (read-only), 'type' or 'shell': only these two take `term.input`, and only a shell takes `term.resize`. */
  tier: 'view' | 'type' | 'shell'
  opened: boolean
  /** The relay has dropped output for this id and said so; nothing more goes until `term.resume`. */
  lagging: boolean
  /** Where the page has acked up to, the offset the last forwarded frame reached, and the end offset of each frame not yet acked. */
  acked: number
  reach: number
  inflight: number[]
  /** The limit on the Mac's first answer; cleared when the view is answered or ends. */
  answerTimer: unknown
}

/**
 * How long a forwarded open may wait for the Mac's first word (`term.opened`, `term.closed` or `error{ref}`). An open the Mac drops
 * without an answer would otherwise hold one of the TERM_MAX_OPEN places until the socket closed. 30 s is past the page's own 20 s.
 */
export const TERM_OPEN_ANSWER_MS = 30_000

/** Frame ids remembered at once (within the open window); a frame past it is refused, never traded for an older id. */
export const TERM_FORWARDED_MAX = 256

/** Input frame ids remembered (so an error about one reaches the asker and is never stored): bounded, and aged out fast. */
export const TERM_INPUT_REMEMBERED_MAX = 4096
const TERM_INPUT_REMEMBERED_MS = 30_000

/** The raw length of a base64url string with no padding. */
const rawLen = (chars: number): number => Math.floor((chars * 3) / 4)

export class TermRouter {
  private subs = new Map<string, Sub>()
  /**
   * Every term frame id this relay passed to the Mac, with the socket that sent it, for the TERM_OPEN_MAX_AGE_MS an open stays valid:
   * an `error{ref}` for one of them (a refused resume or close, an open refused after its socket closed) goes to that socket if it is
   * still there and is otherwise dropped. It must never fall through to the chat path, which would store it as a system message.
   */
  private forwarded = new Map<string, { socketId: string; at: number }>()

  /**
   * Input frame ids, apart from `forwarded`: typing must not fill the set that bounds opens, resumes and closes. Oldest first; when
   * full the oldest goes (an error about it then takes the ordinary path, which stores a fixed-words message and never the input:
   * the relay keeps no input bytes anywhere). At the 50 frames/s limit and 30 s this holds 1,500 ids, so it never fills in use.
   */
  private inputIds = new Map<string, { socketId: string; at: number }>()
  /** When each socket's last input frames were accepted (a sliding second), for the 50/s limit. */
  private inputTimes = new Map<string, number[]>()

  constructor(private h: TermHost) {}

  /** Input ids remembered now (tests: bounded). */
  rememberedInputs(): number {
    return this.inputIds.size
  }

  /** Views open now (tests, and the limit). */
  count(): number {
    return this.subs.size
  }

  /** Shells open now (tests, and the limit). */
  shellCount(): number {
    let n = 0
    for (const sub of this.subs.values()) if (sub.tier === 'shell') n++
    return n
  }

  /** `term.open`, `term.resume`, `term.close`, `term.input` or `term.resize` from an app socket whose device the hub has checked against `device_id`. */
  onApp(
    socketId: string,
    deviceId: string,
    frame: { id: string; type: string; term_id: string; from?: number; tier?: 'view' | 'type' | 'shell' },
    raw: Record<string, unknown>,
  ): void {
    const h = this.h
    const sub = this.subs.get(frame.term_id)
    if (frame.type === 'term.open') {
      this.open(socketId, deviceId, { ...frame, tier: frame.tier ?? 'view' }, raw)
      return
    }
    if (frame.type === 'term.input' || frame.type === 'term.resize') {
      this.input(socketId, deviceId, frame, raw)
      return
    }
    const via = (f: Record<string, unknown>) => {
      this.remember(frame.id, socketId)
      h.sendBridge(f)
    }
    // resume and close act only on a view this very socket opened, signed by the device that opened it
    if (!sub || sub.socketId !== socketId || sub.deviceId !== deviceId) {
      h.appError(socketId, 'bad_frame', 'that terminal is not open on this connection', frame.id)
      return
    }
    if (!h.bridgeOnline()) {
      this.end(frame.term_id, 'mac_offline', true)
      return
    }
    // a close is never refused for room: a full set (one page's resume loop can fill it) must not keep another view running. It is
    // still remembered, so its refusal is routed and never stored. Bounded: each close ends a view, and views come only from opens,
    // which room() still gates.
    if (frame.type === 'term.close') {
      via(raw)
      this.drop(frame.term_id)
      return
    }
    if (!this.room()) {
      h.appError(socketId, 'rate_limited', 'too many terminal requests; try again in a moment', frame.id)
      return
    }
    // resume: output may flow again from the offset the page asked for
    sub.lagging = false
    sub.inflight = []
    sub.acked = frame.from ?? 0
    sub.reach = frame.from ?? 0
    via(raw)
  }

  /**
   * `term.input` (and `term.resize`, which only a shell takes): only from the socket and device the view is bound to, only on a view
   * opened as 'type' or 'shell' and answered by the Mac, and at most TERM_INPUT_PER_S a second per socket. Passed on as it came; never stored, queued or kept: only its id is
   * remembered (briefly) so a refusal reaches the asker. Whether it is written is the Mac's call alone (n, id, device, age).
   */
  private input(
    socketId: string,
    deviceId: string,
    frame: { id: string; type: string; term_id: string },
    raw: Record<string, unknown>,
  ) {
    const h = this.h
    const sub = this.subs.get(frame.term_id)
    const takes = frame.type === 'term.resize' ? sub?.tier === 'shell' : sub?.tier === 'type' || sub?.tier === 'shell'
    if (!sub || sub.socketId !== socketId || sub.deviceId !== deviceId || !takes || !sub.opened) {
      h.appError(socketId, 'bad_frame', 'that terminal does not take typing on this connection', frame.id)
      return
    }
    if (!h.bridgeOnline()) {
      this.end(frame.term_id, 'mac_offline', true)
      return
    }
    const now = h.clock.now()
    const times = (this.inputTimes.get(socketId) ?? []).filter((t) => now - t < 1000)
    if (times.length >= TERM_INPUT_PER_S) {
      this.inputTimes.set(socketId, times)
      h.appError(socketId, 'rate_limited', 'typing too fast; slow down', frame.id)
      return
    }
    times.push(now)
    this.inputTimes.set(socketId, times)
    for (const [id, f] of this.inputIds) {
      if (now - f.at <= TERM_INPUT_REMEMBERED_MS) break // oldest first: the rest are newer
      this.inputIds.delete(id)
    }
    while (this.inputIds.size >= TERM_INPUT_REMEMBERED_MAX)
      this.inputIds.delete(this.inputIds.keys().next().value as string)
    this.inputIds.set(frame.id, { socketId, at: now })
    h.sendBridge(raw)
  }

  /** Room for one more remembered id once the expired ones are gone. A full set refuses the new frame: an old id is never traded for it. */
  private room(): boolean {
    const now = this.h.clock.now()
    for (const [id, f] of this.forwarded) if (now - f.at > TERM_OPEN_MAX_AGE_MS) this.forwarded.delete(id)
    return this.forwarded.size < TERM_FORWARDED_MAX
  }

  private remember(frameId: string, socketId: string): void {
    this.forwarded.set(frameId, { socketId, at: this.h.clock.now() })
  }

  private open(
    socketId: string,
    deviceId: string,
    frame: { id: string; term_id: string; tier: 'view' | 'type' | 'shell' },
    raw: Record<string, unknown>,
  ) {
    const h = this.h
    if (!h.bridgeOnline()) return h.appError(socketId, 'mac_offline', 'your Mac is offline', frame.id)
    if (this.subs.has(frame.term_id)) return h.appError(socketId, 'bad_frame', 'that terminal id is in use', frame.id)
    if (!h.bridgeHas(TERM_VIEW_FEATURE)) {
      h.sendToApp(socketId, mkFrame(h.clock, 'term.closed', { term_id: frame.term_id, why: 'unsupported' }))
      return
    }
    if (frame.tier === 'type' && !h.bridgeHas(TERM_TYPE_FEATURE)) {
      h.sendToApp(socketId, mkFrame(h.clock, 'term.closed', { term_id: frame.term_id, why: 'unsupported' }))
      return
    }
    if (frame.tier === 'shell') {
      if (!h.bridgeHas(TERM_SHELL_FEATURE)) {
        h.sendToApp(socketId, mkFrame(h.clock, 'term.closed', { term_id: frame.term_id, why: 'unsupported' }))
        return
      }
      // one shell at a time per account, answered like the view limit of the Mac (too_many), and it still counts among the views
      if (this.shellCount() >= TERM_SHELL_MAX) {
        h.sendToApp(socketId, mkFrame(h.clock, 'term.closed', { term_id: frame.term_id, why: 'too_many' }))
        return
      }
    }
    if (!this.room())
      return h.appError(socketId, 'rate_limited', 'too many terminal requests; try again in a moment', frame.id)
    if (this.subs.size >= TERM_MAX_OPEN)
      return h.appError(
        socketId,
        'rate_limited',
        `${TERM_MAX_OPEN} terminals are already open; close one first`,
        frame.id,
      )
    this.subs.set(frame.term_id, {
      socketId,
      deviceId,
      openFrameId: frame.id,
      tier: frame.tier,
      opened: false,
      lagging: false,
      acked: 0,
      reach: 0,
      inflight: [],
      answerTimer: null,
    })
    const sub = this.subs.get(frame.term_id) as Sub
    sub.answerTimer = h.clock.setTimeout(() => this.unanswered(frame.term_id, sub), TERM_OPEN_ANSWER_MS)
    this.remember(frame.id, socketId)
    h.sendBridge(raw)
  }

  /** The Mac said nothing to an open within the limit: the place is freed, the asker hears what the page reads as "Mac did not answer". */
  private unanswered(termId: string, sub: Sub): void {
    if (this.subs.get(termId) !== sub || sub.opened) return
    this.drop(termId)
    this.h.appError(sub.socketId, 'mac_offline', 'Your Mac did not answer.', sub.openFrameId)
    // a Mac that was only slow must not start a view for nobody
    if (this.h.bridgeOnline())
      this.h.sendBridge(mkFrame(this.h.clock, 'term.closed', { term_id: termId, why: 'socket_closed' }))
  }

  /** Ends the relay's record of a view (and its answer timer). */
  private drop(termId: string): void {
    const sub = this.subs.get(termId)
    if (sub?.answerTimer != null) this.h.clock.clearTimeout(sub.answerTimer)
    this.subs.delete(termId)
  }

  /** The page's credit: only from the socket the view is bound to; passed on to the Mac as it came. */
  onAck(socketId: string, frame: { term_id: string; upto: number }, raw: Record<string, unknown>): void {
    const sub = this.subs.get(frame.term_id)
    if (!sub || sub.socketId !== socketId || sub.lagging || !this.h.bridgeOnline()) return
    if (frame.upto > sub.acked) sub.acked = frame.upto
    sub.inflight = sub.inflight.filter((end) => end > sub.acked)
    this.h.sendBridge(raw)
  }

  /** `term.opened`, `term.key`, `term.out`, `term.input_ack` or `term.closed` from the Mac: only to the socket the id is bound to. */
  onBridge(
    frame: { type: string; term_id: string; at?: number; bytes_b64?: string },
    raw: Record<string, unknown>,
  ): void {
    const sub = this.subs.get(frame.term_id)
    if (!sub) return // an id nobody opened here, or one already ended: dropped
    const h = this.h
    if (frame.type === 'term.closed') {
      h.sendToApp(sub.socketId, raw)
      this.drop(frame.term_id)
      return
    }
    if (frame.type === 'term.input_ack') {
      h.sendToApp(sub.socketId, raw) // not output: no credit, no window
      return
    }
    if (frame.type === 'term.opened') {
      // A second one is the pane changing size on the Mac: a fresh picture follows, and the credit starts over with it, so a
      // resize while the window was full is never read as a lag.
      if (sub.opened) {
        sub.inflight = []
        sub.acked = sub.reach
        sub.lagging = false
      }
      sub.opened = true
      if (sub.answerTimer != null) h.clock.clearTimeout(sub.answerTimer)
      sub.answerTimer = null
      h.sendToApp(sub.socketId, raw)
      return
    }
    if (!sub.opened || sub.lagging) return
    const at = frame.at ?? 0
    const isKey = frame.type === 'term.key'
    const end = isKey ? at : at + rawLen(frame.bytes_b64?.length ?? 0)
    // a keyframe is a picture, not bytes of the stream: it counts as one frame, and the credit counts from its offset on
    const over =
      h.buffered(sub.socketId) > TERM_SOCKET_BUFFER_MAX ||
      sub.inflight.length >= TERM_WINDOW_FRAMES ||
      (!isKey && end - sub.acked > TERM_WINDOW_BYTES)
    if (over) {
      sub.lagging = true
      h.sendToApp(sub.socketId, mkFrame(h.clock, 'term.closed', { term_id: frame.term_id, why: 'lag' }))
      return
    }
    if (!h.sendToApp(sub.socketId, raw)) return
    if (isKey) {
      sub.acked = at
      sub.inflight = [at]
    } else sub.inflight.push(end)
    sub.reach = end
  }

  /** `error{ref}` from the Mac for an open it refused: to the asker, never stored. True when the ref was an open of ours. */
  onError(ref: string, raw: Record<string, unknown>): boolean {
    for (const [id, sub] of this.subs) {
      if (sub.openFrameId !== ref) continue
      this.h.sendToApp(sub.socketId, raw)
      this.drop(id)
      return true
    }
    const typed = this.inputIds.get(ref)
    if (typed) {
      this.inputIds.delete(ref)
      if (this.h.clock.now() - typed.at > TERM_INPUT_REMEMBERED_MS) return false
      this.h.sendToApp(typed.socketId, raw) // false when the socket is gone: dropped
      return true
    }
    const f = this.forwarded.get(ref)
    if (!f) return false
    this.forwarded.delete(ref)
    if (this.h.clock.now() - f.at > TERM_OPEN_MAX_AGE_MS) return false // forgotten: an old ref is the ordinary path again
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
        this.h.sendBridge(mkFrame(this.h.clock, 'term.closed', { term_id: id, why: 'socket_closed' }))
    }
  }

  /** The Mac went away: every view ends, and each socket is told. Nothing is kept for the next hello. */
  bridgeGone(): void {
    for (const id of [...this.subs.keys()]) this.end(id, 'mac_offline', false)
  }

  private end(termId: string, why: string, tellMac: boolean): void {
    const sub = this.subs.get(termId)
    if (!sub) return
    this.drop(termId)
    this.h.sendToApp(sub.socketId, mkFrame(this.h.clock, 'term.closed', { term_id: termId, why }))
    if (tellMac && this.h.bridgeOnline())
      this.h.sendBridge(mkFrame(this.h.clock, 'term.closed', { term_id: termId, why }))
  }
}
