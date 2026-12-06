// The Mac's side of the terminal view (piece 1: the owner watches the agent's tmux pane, read-only; docs/PROTOCOL.md, "The
// terminal stream"). One control-mode client per watched session (control.ts), one 256 KiB ring per watched session shared by
// its viewers (ring.ts), memory only; a credit window per viewer; the pane is NEVER stalled: output is always read and the
// ring keeps filling, and a viewer that cannot keep up gets a fresh keyframe (a skip ahead) instead of the bytes it missed.
//
// The offsets: the stream's absolute byte offset counts every `%output` byte of the pane. `term.out{at}` carries the offset of its
// first byte; `term.key{at}` is a picture exact for `at`; `term.ack{upto}` and `term.resume{from}` are in the same offsets.
// The control client's stdin takes only the read commands of control.ts (writeControl), and it never writes to a pane. Typing (piece 2,
// the 'type' tier) goes through `writeKeys`, which runs the normal `send-keys -H` after leaving copy mode on its own tmux invocation
// (wiring.ts), and ONLY for a frame that passes every check in `input()`: the view is open and of tier 'type', the signer opened it,
// and `n` is exactly the last written + 1. The caller (inbound-term.ts) has already verified the signature, that the id was never
// seen, and that `ts` is within two minutes. Input is at most once: nothing is ever retried, and what is typed is never stored or
// logged here (the audit row counts bytes and frames only).
//
// Time goes through the bridge's clock only (the 16 ms coalescing, the idle and the maximum time), so a test drives it with a
// fake one. The frames that open, resume and close a view were verified by the caller (inbound-term.ts): signature, pinned
// device, freshness, and an id never seen before.
import {
  b64urlEncode,
  type Frame,
  newUlid,
  TERM_COALESCE_MS,
  TERM_IDLE_S,
  TERM_KEY_MAX_BYTES,
  TERM_MAX_OPEN,
  TERM_MAX_S,
  TERM_OPEN_MAX_AGE_MS,
  TERM_OUT_MAX_BYTES,
  TERM_RING_BYTES,
  TERM_SHELL_MAX,
  TERM_SHELL_RING_BYTES,
  TERM_WINDOW_BYTES,
  TERM_WINDOW_FRAMES,
  termBytes,
} from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import type { Logger } from '../log.ts'
import type { TermAudit } from './audit.ts'
import type { OpenSource, PaneSource } from './control.ts'
import { Ring } from './ring.ts'
import type { ShellOpener, ShellSource } from './shell-link.ts'

type Watch = {
  session: string
  source: PaneSource
  ring: Ring
  views: Set<View>
  flush: unknown
}

type View = {
  termId: string
  deviceId: string
  target: string
  /** 'view' (read-only), 'type' (also takes keys) or 'shell' (a login shell the Mac app runs; its source is a ShellSource). */
  tier: 'view' | 'type' | 'shell'
  watch: Watch
  /** The next offset to send, and the offset the page has acked up to, and where each frame not yet acked ends. */
  next: number
  acked: number
  inflight: number[]
  needKey: boolean
  keying: boolean
  lastKeyAt: number
  rapidKeys: number
  keyWait: unknown
  /** The last picture had to wait for the gap (so it does not start the count over). */
  waited: boolean
  /** Who needs the next keyframe: the page (a resume), or the Mac (an overrun, a resize, the first one). Only the page's count against it. */
  keyFor: 'page' | 'mac'
  idle: unknown
  max: unknown
  bytes: number
  frames: number
  closed: boolean
  /** Input: the last `n` taken (counted the moment it passed the checks), the last one actually written, and the write queue. */
  lastN: number
  written: number
  chain: Promise<void>
  bytesIn: number
  framesIn: number
  /** Acks sent so far: an answer to a refusal that waited out a write is dropped when the write's own ack went out meanwhile. */
  acksSent: number
}

export type TermServiceDeps = {
  clock: Clock
  log: Logger
  /** Sends a frame to the relay without storing it; false when the relay is not connected. */
  send(frame: Frame): boolean
  openSource: OpenSource
  audit: TermAudit
  /** The tmux session a target names (`main` or a thread id), or null when it has none to show. */
  sessionOf(target: string): string | null
  /** Is this device still pinned and not revoked? Asked now and then while its views are open. Absent: always. */
  deviceOk?(deviceId: string): boolean
  /** A view that can type is being opened (`typingInto` already counts it). */
  typeViewOpening?: () => void
  /**
   * Types bytes into a session's pane (leaving copy mode first); true when tmux took them. Absent: this Mac does not take typing,
   * does not list term-type/1, and answers a type open `unsupported`. Never retried, never logged with its bytes.
   */
  writeKeys?(session: string, paneId: string, bytes: Uint8Array): Promise<boolean>
  /** Typing happened on this session (seconds since 1970): the supervisor reads it as the owner being at the keyboard. */
  noteTyping?(session: string, atSeconds: number): void
  /** The last type view of a session closed: the mark is removed (the supervisor must not read old typing as the owner there). */
  clearTyping?(session: string): void
  /**
   * Opens a shell on the Mac app (shell-link.ts) with the owner's signed open frame as received. Absent: this Mac cannot (not a Mac,
   * or a test), does not list term-shell/1, and answers a shell open `unsupported`.
   */
  openShell?: ShellOpener
  /** A shell was opened by this device (it passed the app's own checks and started): the notice to Main and the other devices. */
  shellOpened?(deviceId: string): void
  /**
   * Terminal on demand for an SDK thread (sdk-thread/terminal-flip.ts): an open of a thread that has no pane asks it to put the thread on the
   * CLI, and the open waits (FLIP_WAIT_MS) for the pane the switch starts. A word from a view, and the last view of a thread ending, are told to it.
   */
  mainSdk?: boolean
  flip?: {
    open(target: string): 'flipped' | 'native'
    touch(target: string): void
    released(target: string): void
    /** Returns the threads whose deadline passed; read from the controller's own file, so a restart loses nothing. */
    tick(): void
  }
  idleS?: number
  maxS?: number
}

/** How long an open waits for the pane of a thread it just put on the CLI (the page's own wait for `term.opened` is 20 s). */
export const FLIP_WAIT_MS = 15_000
const FLIP_POLL_MS = 1000
/** The ends of a view that give a flipped thread back at once: the owner's close, and the view's own idle and total limits. */
const RELEASE_WHY: ReadonlySet<string> = new Set(['closed', 'idle', 'max'])
/** How often the flip controller is asked to return a thread whose deadline has passed. */
export const TERMINAL_TICK_MS = 30_000

/** A keyframe asked for sooner than this after the last one waits; a viewer that keeps asking is closed (why `keyframe`). */
export const KEY_MIN_GAP_MS = 2000
const KEY_RAPID_MAX = 5
const GONE_MAX = 1000
const DEVICE_CHECK_MS = 1000
/** Typing is noted for the supervisor at most this often per session. */
const TYPING_NOTE_MS = 5000

const env = (clock: Clock) => ({ v: 1 as const, id: newUlid(), ts: new Date(clock.now()).toISOString() })

export class TermService {
  readonly available = true
  /** True when this Mac can write keys into a pane (the 'type' tier, feature term-type/1). */
  get canType(): boolean {
    return this.d.writeKeys !== undefined
  }
  /** True when this Mac can open a shell on the Mac app (the 'shell' tier, feature term-shell/1). */
  get canShell(): boolean {
    return this.d.openShell !== undefined
  }
  private typingNoted = new Map<string, number>()
  private views = new Map<string, View>()
  private watches = new Map<string, Watch>()
  private opening = new Map<string, Promise<Watch | 'no_pane' | 'unavailable'>>()
  private stopped = false
  /**
   * Views the relay said are gone (their page's socket closed) before their open was handled: that frame is handled at once, while an
   * open waits for its signature check. Remembered for the two minutes an open stays valid, so a tap-then-leave opens nothing and
   * holds no tmux client for nobody.
   */
  private gone = new Map<string, number>()
  /** Opens that passed their check and are waiting for a control client to start, by session: a watch they are about to join is not idle. */
  private starting = new Map<string, number>()

  private flipTimer: unknown = null

  constructor(private d: TermServiceDeps) {
    d.audit.closeOrphans(d.clock.now())
    if (d.flip) this.flipTick()
  }

  /** At once (a restarted bridge reads the old deadlines) and then every TERMINAL_TICK_MS, until the service stops. */
  private flipTick(): void {
    if (this.stopped) return
    try {
      this.d.flip?.tick()
    } catch (e) {
      this.d.log.warn('terminal flip tick failed', { error: (e as Error).message })
    }
    this.flipTimer = this.d.clock.setTimeout(() => this.flipTick(), TERMINAL_TICK_MS)
  }

  // ---- what a test or the status line may read --------------------------------------------------------------------

  goneCount(): number {
    return this.gone.size
  }
  viewCount(): number {
    return this.views.size
  }
  watchCount(): number {
    return this.watches.size
  }
  /** Whether a view that can type into this target's pane is open, or opening. */
  typingInto(target: string): boolean {
    return [...this.views.values()].some((v) => v.tier === 'type' && v.target === target)
  }
  /** The stream offset reached on a session's pane (how many output bytes were read), or null when it is not watched. */
  head(session: string): number | null {
    return this.watches.get(session)?.ring.head ?? null
  }
  /** Where a view's next frame starts and where the page has acked to; null for an id that is not open. */
  position(termId: string): { next: number; acked: number; inflight: number } | null {
    const v = this.views.get(termId)
    return v ? { next: v.next, acked: v.acked, inflight: v.inflight.length } : null
  }

  // ---- frames from the page (verified by the caller) ---------------------------------------------------------------

  async open(
    frame: { term_id: string; target?: string | undefined; tier?: 'view' | 'type' | 'shell' },
    deviceId: string,
    /** The owner's signed frame as received (a shell passes it on to the app, which checks the signature itself). */
    raw?: Record<string, unknown>,
  ): Promise<void> {
    const d = this.d
    const termId = frame.term_id
    const tier = frame.tier ?? 'view'
    if (this.stopped) return void this.sendClosed(termId, 'restart')
    if (tier === 'type' && !this.canType) return void this.sendClosed(termId, 'unsupported')
    if (tier === 'shell' && !this.canShell) return void this.sendClosed(termId, 'unsupported')
    const left = this.gone.get(termId)
    if (left !== undefined && d.clock.now() - left <= TERM_OPEN_MAX_AGE_MS)
      return void this.sendClosed(termId, 'refused')
    const same = this.views.get(termId)
    if (same) {
      // The closed we answer makes the relay drop its binding for this id, so the view that holds it ends too: relay and Mac stay in step.
      d.log.security('terminal open repeats an id in use', { term_id: termId })
      return void this.closeView(same, 'refused', true)
    }
    if (this.views.size >= TERM_MAX_OPEN) return void this.sendClosed(termId, 'too_many')
    if (tier === 'shell') return this.openShell(termId, deviceId, raw)
    const session = frame.target === undefined ? null : d.sessionOf(frame.target)
    if (!session || frame.target === undefined) return void this.sendClosed(termId, 'no_pane')
    // a thread with no pane because it runs on the SDK: put it on the CLI (at idle, by the switch) and wait for its pane below
    const flipped = d.flip?.open(frame.target) === 'flipped'
    // The SDK owns this bridge. Only the replacement pane's bridge may open Main's terminal.
    if (frame.target === 'main' && d.mainSdk) return void this.sendClosed(termId, flipped ? 'switching' : 'no_pane')
    // Counted before the first await: two opens at once must not both pass the limit.
    const reserve = this.reserve(termId, deviceId, frame.target, tier)
    this.views.set(termId, reserve)
    if (tier === 'type') d.typeViewOpening?.() // before the first await, so before the view is announced or takes a key
    this.starting.set(session, (this.starting.get(session) ?? 0) + 1)
    let watch = await this.watchFor(session)
    if (watch === 'no_pane' && flipped) watch = await this.waitForPane(session, termId)
    const stillStarting = (this.starting.get(session) ?? 1) - 1
    if (stillStarting > 0) this.starting.set(session, stillStarting)
    else this.starting.delete(session)
    if (watch === 'no_pane' || watch === 'unavailable' || this.stopped || reserve.closed) {
      if (this.views.get(termId) === reserve) this.views.delete(termId)
      if (!reserve.closed)
        this.sendClosed(
          termId,
          watch === 'no_pane'
            ? flipped
              ? 'switching'
              : 'no_pane'
            : watch === 'unavailable'
              ? 'unsupported'
              : 'restart',
        )
      // the viewer left (or the Mac stopped) while the control client was starting: it must not be left running for nobody
      if (watch !== 'no_pane' && watch !== 'unavailable') this.dropIfEmpty(watch)
      return
    }
    reserve.watch = watch
    watch.views.add(reserve)
    const idleMs = (d.idleS ?? TERM_IDLE_S) * 1000
    const maxMs = (d.maxS ?? TERM_MAX_S) * 1000
    reserve.idle = d.clock.setTimeout(() => this.closeView(reserve, 'idle', true), idleMs)
    reserve.max = d.clock.setTimeout(() => this.closeView(reserve, 'max', true), maxMs)
    d.audit.open({ term_id: termId, tier, device_id: deviceId, target: frame.target, opened_at: d.clock.now() })
    const size = watch.source.size()
    d.send({
      ...env(d.clock),
      type: 'term.opened',
      term_id: termId,
      tier,
      cols: size.cols,
      rows: size.rows,
      idle_s: d.idleS ?? TERM_IDLE_S,
      max_s: d.maxS ?? TERM_MAX_S,
    })
    this.pump(reserve)
  }

  /** Asks again for the pane of a thread just put on the CLI, each second, until it comes or FLIP_WAIT_MS has passed (or the page left). */
  private async waitForPane(session: string, termId: string): Promise<Watch | 'no_pane' | 'unavailable'> {
    const until = this.d.clock.now() + FLIP_WAIT_MS
    for (;;) {
      await new Promise<void>((r) => this.d.clock.setTimeout(r, FLIP_POLL_MS))
      const left = this.gone.has(termId) || this.stopped
      const w = left ? 'no_pane' : await this.watchFor(session)
      if (w !== 'no_pane' || left || this.d.clock.now() >= until) return w
    }
  }

  /**
   * The thread's last view ended: the flip controller may take it back, but only for an end the owner (or a timer) chose. A dropped
   * connection, the Mac going offline, a revoke or a bridge stop is not a close: the record stays and its deadline decides.
   */
  private releaseTarget(target: string, why: string): void {
    if (!RELEASE_WHY.has(why)) return
    if (!target || !this.d.flip) return
    if ([...this.views.values()].some((v) => v.target === target && !v.closed)) return
    this.d.flip.released(target)
  }

  /** A view that is counted at once (before the first await), and not yet attached to a watch. */
  private reserve(termId: string, deviceId: string, target: string, tier: View['tier']): View {
    return {
      termId,
      deviceId,
      target,
      tier,
      watch: undefined as unknown as Watch,
      next: 0,
      acked: 0,
      inflight: [],
      needKey: true,
      keying: false,
      lastKeyAt: Number.NEGATIVE_INFINITY,
      rapidKeys: 0,
      keyWait: null,
      waited: false,
      keyFor: 'mac',
      idle: null,
      max: null,
      bytes: 0,
      frames: 0,
      closed: false,
      lastN: 0,
      written: 0,
      chain: Promise.resolve(),
      bytesIn: 0,
      framesIn: 0,
      acksSent: 0,
    }
  }

  /**
   * A shell: the Mac app runs the pty (shell-link.ts), so there is no tmux watch to share; the shell's own ring (512 KiB) and its one
   * viewer are the watch. At most TERM_SHELL_MAX at once (the relay says so too). The answer is the app's: no app is `no_mac_app`,
   * its own refusal is `refused`, and `opened` is passed on with the app's size and times.
   */
  private async openShell(termId: string, deviceId: string, raw: Record<string, unknown> | undefined): Promise<void> {
    const d = this.d
    if (!d.openShell || !raw) return void this.sendClosed(termId, 'refused')
    let shells = 0
    for (const v of this.views.values()) if (v.tier === 'shell') shells++
    if (shells >= TERM_SHELL_MAX) return void this.sendClosed(termId, 'too_many')
    const reserve = this.reserve(termId, deviceId, '', 'shell')
    this.views.set(termId, reserve)
    let source: ShellSource | { error: string }
    try {
      source = await d.openShell(raw, termId)
    } catch {
      source = { error: 'no_mac_app' }
    }
    if ('error' in source || this.stopped || reserve.closed) {
      if (this.views.get(termId) === reserve) this.views.delete(termId)
      if (!('error' in source)) source.end(this.stopped ? 'restart' : 'socket_closed') // nobody is looking any more: the shell must not run for nobody
      if (!reserve.closed)
        this.sendClosed(termId, 'error' in source ? source.error : this.stopped ? 'restart' : 'socket_closed')
      return
    }
    const watch = this.makeWatch(`shell:${termId}`, source, TERM_SHELL_RING_BYTES)
    source.onSkip((at) => watch.ring.skipTo(at))
    source.onClosed((why) => this.closeView(reserve, why, true))
    reserve.watch = watch
    watch.views.add(reserve)
    reserve.idle = d.clock.setTimeout(() => this.closeView(reserve, 'idle', true), (d.idleS ?? TERM_IDLE_S) * 1000)
    reserve.max = d.clock.setTimeout(() => this.closeView(reserve, 'max', true), (d.maxS ?? TERM_MAX_S) * 1000)
    d.audit.open({ term_id: termId, tier: 'shell', device_id: deviceId, target: '', opened_at: d.clock.now() })
    const size = source.size()
    d.send({
      ...env(d.clock),
      type: 'term.opened',
      term_id: termId,
      tier: 'shell',
      cols: size.cols,
      rows: size.rows,
      idle_s: source.idleS,
      max_s: source.maxS,
    })
    try {
      d.shellOpened?.(deviceId)
    } catch (e) {
      d.log.warn('shell open notice failed', { error: (e as Error).message })
    }
    this.pump(reserve)
  }

  /**
   * `term.input`, after the caller verified it (signature, pinned device, an id never seen, `ts` within two minutes). Written only
   * when the view is open and of tier 'type', the signer opened it, and `n` is exactly the last taken + 1; anything else writes
   * NOTHING (a duplicate or a gap is answered with the last n written, so the page learns where the Mac is). The writes of a view
   * run one at a time in n order; a write that fails is never retried or acked: the view closes (`input_failed`) and the page
   * shows every unacked key as Not sent.
   */
  async input(
    frame: { term_id: string; n: number; bytes_b64: string },
    deviceId: string,
    /** The owner's signed frame as received: a shell forwards it to the app, which checks the signature itself. */
    raw?: Record<string, unknown>,
  ): Promise<void> {
    const v = this.views.get(frame.term_id)
    if (!v || v.closed || !v.watch) return // no such session (a restart, a closed view, one still starting): nothing to write to
    if (v.deviceId !== deviceId)
      return void this.d.log.security('terminal input from another device', { term_id: frame.term_id })
    const shell = v.tier === 'shell' ? (v.watch.source as ShellSource) : null
    if (v.tier === 'view' || (shell ? !raw : !this.d.writeKeys))
      return void this.d.log.security('terminal input on a view that does not take typing', { term_id: frame.term_id })
    this.touch(v) // typing is the page speaking
    this.sweepDevices()
    if (v.closed) return
    if (frame.n !== v.lastN + 1) return void this.ackAfterWrites(v)
    let bytes: Uint8Array
    try {
      bytes = termBytes(frame.bytes_b64)
    } catch {
      return void this.ackAfterWrites(v) // the schema refused this before it got here; belt and braces
    }
    // taken NOW, before the first await: the same n arriving again an instant later is a duplicate, never a second write
    v.lastN = frame.n
    const n = frame.n
    const write = this.d.writeKeys
    v.chain = v.chain.then(async () => {
      if (v.closed) return
      if (shell && raw) {
        // The app writes it (after its own signature, device, n, id and age checks) and says which n it reached: that is what the page is told.
        let reached: number | null = null
        try {
          reached = await shell.input(raw)
        } catch {
          reached = null // never the error's text
        }
        if (v.closed) return
        if (reached === null) {
          this.d.log.warn('shell input was not answered by the app; view closed')
          return void this.closeView(v, 'input_failed', true)
        }
        if (reached < n) {
          // The app refused this frame, but the bridge has already taken `n`: from here every key would be a gap at the app and the page
          // would sit deaf with keys Not sent. Like a failed write at a tmux pane, the view ends and the page is told why.
          this.d.log.warn('shell input was refused by the app; view closed')
          return void this.closeView(v, 'input_failed', true)
        }
        v.bytesIn += bytes.length
        v.framesIn++
        v.written = reached
        return void this.sendInputAck(v)
      }
      if (!write) return
      let ok = false
      try {
        ok = await write.call(this.d, v.watch.session, v.watch.source.paneId, bytes)
      } catch {
        ok = false // never the error's text: it could carry the bytes
      }
      if (v.closed) return
      if (!ok) {
        this.d.log.warn('terminal input could not be written; view closed')
        return void this.closeView(v, 'input_failed', true)
      }
      v.written = n
      v.bytesIn += bytes.length
      v.framesIn++
      this.sendInputAck(v)
      this.noteTyping(v.watch.session)
    })
    await v.chain
  }

  /** A signed input that failed its age check (late): nothing is written; the owner's own device is told where the Mac is. */
  refusedInput(termId: string, deviceId: string): void {
    const v = this.views.get(termId)
    if (!v || v.closed || !v.watch || v.deviceId !== deviceId || v.tier === 'view') return
    this.ackAfterWrites(v)
  }

  /**
   * `term.resize`, after the caller verified it: the owner's window changed size. Only a shell takes it (it is the owner's own pty; the
   * agent's pane keeps its size) and only from the device that opened it; the app gets the clamped size.
   */
  resize(termId: string, cols: number, rows: number, deviceId: string): void {
    const v = this.views.get(termId)
    if (!v || v.closed || !v.watch || v.tier !== 'shell') return
    if (v.deviceId !== deviceId)
      return void this.d.log.security('terminal resize from another device', { term_id: termId })
    this.touch(v)
    ;(v.watch.source as ShellSource).resize(cols, rows)
  }

  /**
   * An answer to a refused frame says where the Mac IS, so it waits for every write already taken: a duplicate of the frame being
   * written must not make the page read "refused" (the key is landing), and a write that then fails sends no ack at all.
   */
  private ackAfterWrites(v: View): void {
    const mark = v.acksSent
    // A write that finished meanwhile sent its own ack (the same n): a second one would reach a page that has already moved on.
    void v.chain.then(() => v.acksSent === mark && this.sendInputAck(v))
  }

  private sendInputAck(v: View): void {
    if (v.closed) return
    v.acksSent++
    this.d.send({ ...env(this.d.clock), type: 'term.input_ack', term_id: v.termId, n: v.written })
  }

  private noteTyping(session: string): void {
    const now = this.d.clock.now()
    const last = this.typingNoted.get(session)
    if (!this.d.noteTyping || (last !== undefined && now - last < TYPING_NOTE_MS)) return
    this.typingNoted.set(session, now)
    this.d.noteTyping(session, Math.floor(now / 1000))
  }

  /** The page asks again from offset `from` (after a lag, or a reconnect on the same connection). */
  resume(termId: string, from: number, deviceId: string): void {
    const v = this.views.get(termId)
    if (!v || v.closed || !v.watch) return
    if (v.deviceId !== deviceId)
      return void this.d.log.security('terminal resume from another device', { term_id: termId })
    this.touch(v)
    const ring = v.watch.ring
    v.acked = from
    v.inflight = []
    if (from >= ring.start && from <= ring.head) {
      v.next = from
      v.needKey = false
    } else {
      v.needKey = true // fallen out of the ring (or from an offset this stream never reached): a fresh keyframe
      v.keyFor = 'page'
    }
    this.pump(v)
  }

  /** The owner closed the view. */
  close(termId: string, deviceId: string): void {
    const v = this.views.get(termId)
    if (!v || v.closed) return
    if (v.deviceId !== deviceId)
      return void this.d.log.security('terminal close from another device', { term_id: termId })
    this.closeView(v, 'closed', false)
  }

  /** The credit: the page has drawn up to `upto`. Also its sign of life (a page that is looking sends it now and then). */
  ack(termId: string, upto: number): void {
    const v = this.views.get(termId)
    if (!v || v.closed || !v.watch) return
    this.touch(v)
    this.sweepDevices()
    if (upto > v.acked) v.acked = Math.min(upto, v.next)
    v.inflight = v.inflight.filter((end) => end > v.acked)
    this.pump(v)
  }

  /** The relay says the viewer's connection closed: nobody is there. Said once, and not answered. */
  viewerGone(termId: string, why: string): void {
    const now = this.d.clock.now()
    for (const [id, at] of this.gone) if (now - at > TERM_OPEN_MAX_AGE_MS) this.gone.delete(id)
    // bounded: when full the oldest goes (a Map keeps insertion order)
    while (this.gone.size >= GONE_MAX) this.gone.delete(this.gone.keys().next().value as string)
    this.gone.set(termId, now)
    const v = this.views.get(termId)
    if (v && !v.closed) this.closeView(v, why === 'mac_offline' ? 'mac_offline' : 'socket_closed', false)
  }

  /** A device was revoked: its views end at once, and each page is told. */
  endDevice(deviceId: string): void {
    for (const v of [...this.views.values()]) if (v.deviceId === deviceId) this.closeView(v, 'revoked', true)
    this.sweepWatches()
  }

  private lastDeviceCheck = Number.NEGATIVE_INFINITY
  /** A revoke made where this process cannot be told (the devices file, from the CLI) is noticed here, at most once a second. */
  private sweepDevices(): void {
    const now = this.d.clock.now()
    if (!this.d.deviceOk || now - this.lastDeviceCheck < DEVICE_CHECK_MS) return
    this.lastDeviceCheck = now
    for (const v of [...this.views.values()]) if (!this.d.deviceOk(v.deviceId)) this.closeView(v, 'revoked', true)
  }

  /** Every view ends (the relay's socket closed: its pages are gone, so nobody can be told). New views may open later. */
  endAll(why: string, tell: boolean): void {
    for (const v of [...this.views.values()]) this.closeView(v, why, tell)
    this.sweepWatches()
  }

  /** A watch with no viewer and no open about to join it stops its control client (a view closed while it was still starting). */
  private sweepWatches(): void {
    for (const w of [...this.watches.values()]) this.dropIfEmpty(w)
  }
  private dropIfEmpty(w: Watch): void {
    if (w.views.size === 0 && (this.starting.get(w.session) ?? 0) === 0) this.dropWatch(w)
  }

  /** The bridge is stopping: every view ends, each page is told while it still can be, and no new one opens. */
  stopAll(why = 'restart'): void {
    this.stopped = true
    this.d.clock.clearTimeout(this.flipTimer)
    this.endAll(why, true)
  }

  // ---- the watch of one session ------------------------------------------------------------------------------------

  private watchFor(session: string): Promise<Watch | 'no_pane' | 'unavailable'> {
    const have = this.watches.get(session)
    if (have) return Promise.resolve(have)
    let p = this.opening.get(session)
    if (!p) {
      // an opener that throws or rejects is "unavailable", and is never remembered as this session's opener
      let started: ReturnType<typeof this.d.openSource>
      try {
        started = this.d.openSource(session)
      } catch {
        started = Promise.resolve({ error: 'unavailable' as const })
      }
      p = started
        .catch(() => ({ error: 'unavailable' as const }))
        .then((s) => {
          this.opening.delete(session)
          if ('error' in s) return s.error === 'unavailable' ? ('unavailable' as const) : ('no_pane' as const)
          return this.makeWatch(session, s, TERM_RING_BYTES)
        })
      this.opening.set(session, p)
    }
    return p
  }

  /** A watch on a source: its ring, its output pump (coalesced), its size changes and its end. Kept in `watches` by session. */
  private makeWatch(session: string, s: PaneSource, ringBytes: number): Watch {
    const watch: Watch = { session, source: s, ring: new Ring(ringBytes), views: new Set(), flush: null }
    this.watches.set(session, watch)
    s.onOutput((data) => {
      watch.ring.push(data)
      // coalesced: at most one flush per 16 ms, whatever the pane prints
      watch.flush ??= this.d.clock.setTimeout(() => {
        watch.flush = null
        this.sweepDevices()
        for (const v of [...watch.views]) this.pump(v)
      }, TERM_COALESCE_MS)
    })
    s.onResize(() => {
      // The pane's size changed under the view (the Mac's own window, never a remote one: a remote viewer cannot resize it).
      // Each page is told the new size and then gets a fresh picture.
      for (const v of [...watch.views]) {
        const size = s.size()
        this.d.send({
          ...env(this.d.clock),
          type: 'term.opened',
          term_id: v.termId,
          tier: v.tier,
          cols: size.cols,
          rows: size.rows,
          idle_s: this.d.idleS ?? TERM_IDLE_S,
          max_s: this.d.maxS ?? TERM_MAX_S,
        })
        v.needKey = true
        v.keyFor = 'mac'
        v.inflight = []
        v.acked = v.next
        this.pump(v)
      }
    })
    s.onEnd(() => {
      for (const v of [...watch.views]) this.closeView(v, 'pane_gone', true)
      this.dropWatch(watch)
    })
    return watch
  }

  private dropWatch(w: Watch): void {
    if (this.watches.get(w.session) === w) this.watches.delete(w.session)
    if (w.flush) this.d.clock.clearTimeout(w.flush)
    w.flush = null
    w.source.close()
  }

  // ---- sending -----------------------------------------------------------------------------------------------------

  private pump(v: View): void {
    if (v.closed || !v.watch) return
    const ring = v.watch.ring
    for (;;) {
      if (v.inflight.length >= TERM_WINDOW_FRAMES) return // window full: the pane is still read, the ring keeps filling
      if (!v.needKey && v.next < ring.start) {
        v.needKey = true
        v.keyFor = 'mac'
      } // the ring has moved past what this viewer has not been sent
      if (v.needKey) {
        if (!v.keying && !this.keyGate(v)) void this.sendKey(v)
        return
      }
      const room = v.acked + TERM_WINDOW_BYTES - v.next
      if (v.next >= ring.head || room <= 0) return
      const data = ring.slice(v.next, Math.min(TERM_OUT_MAX_BYTES, room))
      this.d.send({
        ...env(this.d.clock),
        type: 'term.out',
        term_id: v.termId,
        at: v.next,
        bytes_b64: b64urlEncode(data),
      })
      v.next += data.length
      v.inflight.push(v.next)
      v.bytes += data.length
      v.frames++
    }
  }

  /**
   * True while a keyframe must wait: one was sent less than KEY_MIN_GAP_MS ago. The wait is a timer, and a viewer that has to wait
   * again and again (KEY_RAPID_MAX times in a row) is not served forever: its view closes with why `keyframe`.
   */
  private keyGate(v: View): boolean {
    const wait = v.lastKeyAt + KEY_MIN_GAP_MS - this.d.clock.now()
    if (wait <= 0) return false
    if (v.keyWait === null) {
      // Only a viewer that keeps asking is counted: a keyframe the Mac needs (an overrun on a fast log, a window being dragged) is
      // paced by the gap, which caps its cost at one per KEY_MIN_GAP_MS, and never closes a viewer that did nothing.
      if (v.keyFor === 'page' && ++v.rapidKeys > KEY_RAPID_MAX) {
        this.closeView(v, 'keyframe', true)
        return true
      }
      v.waited = true
      v.keyWait = this.d.clock.setTimeout(() => {
        v.keyWait = null
        this.pump(v)
      }, wait)
    }
    return true
  }

  private async sendKey(v: View): Promise<void> {
    v.keying = true
    let snap: Awaited<ReturnType<PaneSource['snapshot']>> = null
    try {
      snap = await v.watch.source.snapshot()
    } catch (e) {
      this.d.log.warn('terminal keyframe failed', { error: (e as Error).message })
    }
    v.keying = false
    if (v.closed) return
    if (!snap) return // tmux did not answer: the pane's end, if that is it, closes the view through onEnd
    if (snap.bytes.length > TERM_KEY_MAX_BYTES) {
      // the source cuts a picture to fit, so this is a bug and not a pane: never send what the relay and the page refuse
      this.d.log.warn('terminal keyframe over the cap; view closed', { bytes: snap.bytes.length })
      this.closeView(v, 'keyframe', true)
      return
    }
    if (!v.waited) v.rapidKeys = 0 // asked after the gap on its own: not asking again and again, so the count starts over
    v.waited = false
    v.lastKeyAt = this.d.clock.now()
    this.d.send({
      ...env(this.d.clock),
      type: 'term.key',
      term_id: v.termId,
      at: snap.at,
      bytes_b64: b64urlEncode(snap.bytes),
    })
    v.bytes += snap.bytes.length
    v.frames++
    // the picture replaces everything before it: the stream goes on from `at`, and the credit counts from there
    v.next = snap.at
    v.acked = snap.at
    v.inflight = [snap.at]
    v.needKey = false
    v.keyFor = 'mac'
    this.pump(v)
  }

  private sendClosed(termId: string, why: string): void {
    this.d.send({ ...env(this.d.clock), type: 'term.closed', term_id: termId, why })
  }

  // ---- ending ------------------------------------------------------------------------------------------------------

  /** Any word from the page moves the idle time on. */
  private touch(v: View): void {
    if (v.tier !== 'shell') this.d.flip?.touch(v.target)
    this.d.clock.clearTimeout(v.idle)
    v.idle = this.d.clock.setTimeout(() => this.closeView(v, 'idle', true), (this.d.idleS ?? TERM_IDLE_S) * 1000)
  }

  private closeView(v: View, why: string, tell: boolean): void {
    if (v.closed) return
    v.closed = true
    this.d.clock.clearTimeout(v.idle)
    this.d.clock.clearTimeout(v.max)
    this.d.clock.clearTimeout(v.keyWait)
    if (this.views.get(v.termId) === v) this.views.delete(v.termId)
    if (tell) this.sendClosed(v.termId, why)
    if (!v.watch) {
      this.releaseTarget(v.target, why)
      return
    }
    // a shell ends with a word to the app; the connection closing is what stops the shell there, whatever the word
    if (v.tier === 'shell') (v.watch.source as ShellSource).end(why)
    this.d.audit.close(v.termId, this.d.clock.now(), why, v.bytes, v.frames, v.bytesIn, v.framesIn)
    v.watch.views.delete(v)
    if (v.tier === 'type' && ![...v.watch.views].some((o) => o.tier === 'type')) {
      this.typingNoted.delete(v.watch.session)
      this.d.clearTyping?.(v.watch.session)
    }
    this.dropIfEmpty(v.watch) // the last viewer left: the control client stops
    this.releaseTarget(v.target, why)
  }
}
