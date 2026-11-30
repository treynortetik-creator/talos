// The bridge's side of the shell tier (docs/PROTOCOL.md, "The shell"): the CLIENT of `$TALOS_APP_HOME/run/shell.sock`, the Unix
// socket the Mac app listens on. One connection is one shell: the app runs the pty and ends the shell when the connection closes,
// for any reason. This file speaks the contract (~/Talos-shared/specs/rterm-shell-contract.md, kept in step with the Swift
// `RemoteShellHost`): newline-delimited JSON, UTF-8, each line at most 256 KiB, every field required, no extra fields, both ways.
//
//   bridge -> app   open{signed_b64url} input{signed_b64url} resize{cols,rows} keyframe close{why}
//   app -> bridge   opened{term_id,cols,rows,idle_s,max_s} out{at,b64} key{at,b64} input_ack{n} closed{why}
//
// `open` and `input` carry the owner's signed frame as the relay delivered it (the parsed object as it arrived, never one rebuilt from
// the schema), because the app checks the signature itself and never trusts the bridge for it. The signature is over the canonical
// form, so any serialisation of the same object verifies.
//
// The app is not trusted to be well-formed: a line that is not exactly one of the shapes above, a stream offset that does not follow
// the last, a `key` nobody asked for, an `input_ack` nobody waits for, or anything over a cap closes the connection (and so the
// shell). Nothing here is ever logged with what the shell printed or what was typed: the log gets fixed words only.
//
// It is a PaneSource, so the terminal service keeps its ring, credit window, resume and keyframe logic for a shell unchanged, keyed
// on the app's `at`.
import { lstatSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import {
  b64urlEncode,
  TERM_KEY_MAX_BYTES,
  TERM_OUT_MAX_BYTES,
  TERM_SIZE_MAX,
  TermId,
  termB64Chars,
  termBytes,
} from '@talos-app/protocol'
import { z } from 'zod'
import type { Clock } from '../clock.ts'
import type { Logger } from '../log.ts'
import type { PaneSource } from './control.ts'

export const shellSockPath = (home: string) => join(home, 'run', 'shell.sock')

/** A line from the app is at most this long, newline not counted. */
export const SHELL_LINE_MAX = 256 * 1024
/**
 * The app has this long to answer `open` (its own checks, then the shell starting) before the open ends as `open_timeout`. Shorter than
 * the page's own 20 s wait for `term.opened`, so the bridge gives up (and tells the page why) before the page does.
 */
export const SHELL_OPEN_MS = 15_000
/** The app has this long to answer `keyframe`; past it the shell ends (`keyframe`). */
export const SHELL_KEY_MS = 10_000
/** The app has this long to answer one `input` with its `input_ack`; past it the shell ends (`input_failed`). */
export const SHELL_INPUT_MS = 10_000
/** A remote resize is clamped to these (contract: 20..500 columns, 5..200 rows). */
export const SHELL_COLS = { min: 20, max: 500 }
export const SHELL_ROWS = { min: 5, max: 200 }

const WORD = /^[a-z][a-z_]{0,23}$/
const SIZE = z.number().int().min(1).max(TERM_SIZE_MAX)
const OFFSET = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const bytesB64 = (maxBytes: number) =>
  z
    .string()
    .min(1)
    .max(termB64Chars(maxBytes))
    .regex(/^[A-Za-z0-9_-]+$/)
    .refine((s) => s.length % 4 !== 1)

/** Every line the app may send; anything else is a bad line. */
const AppLine = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('opened'),
    term_id: TermId,
    cols: SIZE,
    rows: SIZE,
    idle_s: z.number().int().min(1).max(86_400),
    max_s: z.number().int().min(1).max(86_400),
  }),
  z.strictObject({ op: z.literal('out'), at: OFFSET, b64: bytesB64(TERM_OUT_MAX_BYTES) }),
  z.strictObject({ op: z.literal('key'), at: OFFSET, b64: bytesB64(TERM_KEY_MAX_BYTES) }),
  z.strictObject({ op: z.literal('input_ack'), n: OFFSET }),
  z.strictObject({ op: z.literal('closed'), why: z.string().regex(WORD) }),
])

/** What the terminal service needs of a shell: a PaneSource, plus the ways a shell differs from a tmux pane. */
export interface ShellSource extends PaneSource {
  /** The app's own idle and maximum time for this shell, as it said in `opened`. */
  readonly idleS: number
  readonly maxS: number
  /** The shell ended: the app said `closed{why}`, the connection went away, or the app sent a bad line. Said once; late callers hear it at once. */
  onClosed(cb: (why: string) => void): void
  /** A `key` stands for a point ahead of what the bridge has been sent: the stream's offset jumps there (called before any output behind the key). */
  onSkip(cb: (at: number) => void): void
  /** Forwards one owner `term.input` frame as received. Resolves with the last `n` the app says it wrote, or null when the shell is gone or the app did not answer. */
  input(signed: Record<string, unknown>): Promise<number | null>
  /** The owner's window changed size; clamped. */
  resize(cols: number, rows: number): void
  /** Ends the shell: `close{why}`, then the connection closes. Idempotent. */
  end(why: string): void
}

export type ShellOpener = (signed: Record<string, unknown>, termId: string) => Promise<ShellSource | { error: string }>

export type ShellOpenerOptions = {
  /** Where the app listens; read at each open. */
  sockPath: () => string
  clock: Clock
  log: Logger
  /** Test seam: the user id the socket must belong to (default: this process's). */
  uid?: number | undefined
  /** Test seam: the user id the `run/` folder must belong to (default: `uid`), so a test can fail the folder check alone. */
  folderUid?: number | undefined
}

const clamp = (n: number, r: { min: number; max: number }) => Math.max(r.min, Math.min(r.max, Math.round(n)))
const encodeFrame = (frame: Record<string, unknown>) => b64urlEncode(new TextEncoder().encode(JSON.stringify(frame)))

class ShellLink implements ShellSource {
  readonly paneId = ''
  idleS = 0
  maxS = 0
  private cols = 0
  private rows = 0
  private phase: 'connecting' | 'opening' | 'open' | 'over' = 'connecting'
  private streamAt = 0
  private buf: Buffer = Buffer.alloc(0)
  private outCbs: Array<(d: Uint8Array) => void> = []
  private early: Uint8Array[] | null = []
  private closedCbs: Array<(why: string) => void> = []
  private closedWhy: string | null = null
  private skipCbs: Array<(at: number) => void> = []
  private keyWait: {
    resolve: (r: { at: number; bytes: Uint8Array } | null) => void
    promise: Promise<{ at: number; bytes: Uint8Array } | null>
    timer: unknown
  } | null = null
  private inputs: Array<{ n: number; resolve: (n: number | null) => void; timer: unknown }> = []
  private maxForwardedN = 0
  private lastAckN = 0
  private openTimer: unknown = null

  constructor(
    private sock: Socket,
    private o: ShellOpenerOptions,
    private termId: string,
    private opened: (r: ShellSource | { error: string }) => void,
  ) {
    sock.on('connect', () => {
      if (this.phase === 'connecting') this.phase = 'opening'
    })
    sock.on('data', (d: Buffer) => this.onData(d))
    sock.on('error', () => this.finish(this.phase === 'connecting' ? 'no_mac_app' : 'socket_closed'))
    sock.on('close', () => this.finish(this.phase === 'connecting' ? 'no_mac_app' : 'socket_closed'))
    sock.on('end', () => this.finish('socket_closed'))
  }

  /** Called once connected: sends the open and starts the wait for the app's answer. */
  start(signed: Record<string, unknown>): void {
    this.phase = 'opening'
    this.openTimer = this.o.clock.setTimeout(() => this.finish('open_timeout'), SHELL_OPEN_MS)
    this.write({ op: 'open', signed_b64url: encodeFrame(signed) })
  }

  // ---- PaneSource --------------------------------------------------------------------------------------------------

  size() {
    return { cols: this.cols, rows: this.rows }
  }
  offset() {
    return this.streamAt
  }
  onOutput(cb: (d: Uint8Array) => void) {
    this.outCbs.push(cb)
    // what arrived in the same read as `opened`, before anyone listened
    const held = this.early
    this.early = null
    if (held) for (const d of held) cb(d)
  }
  onResize() {
    // the app never reports a size of its own: the owner's remote window is the only one that changes it
  }
  onEnd() {
    // a shell ends through onClosed, which says why
  }
  snapshot(): Promise<{ at: number; bytes: Uint8Array } | null> {
    if (this.phase !== 'open') return Promise.resolve(null)
    if (this.keyWait) return this.keyWait.promise
    let resolve!: (r: { at: number; bytes: Uint8Array } | null) => void
    const promise = new Promise<{ at: number; bytes: Uint8Array } | null>((r) => {
      resolve = r
    })
    this.keyWait = { resolve, promise, timer: this.o.clock.setTimeout(() => this.finish('keyframe'), SHELL_KEY_MS) }
    this.write({ op: 'keyframe' })
    return promise
  }
  close() {
    if (this.phase === 'over') return
    this.settle('socket_closed', false)
  }

  // ---- ShellSource -------------------------------------------------------------------------------------------------

  onClosed(cb: (why: string) => void) {
    if (this.closedWhy !== null) return void cb(this.closedWhy)
    this.closedCbs.push(cb)
  }
  onSkip(cb: (at: number) => void) {
    this.skipCbs.push(cb)
  }
  input(signed: Record<string, unknown>): Promise<number | null> {
    if (this.phase !== 'open') return Promise.resolve(null)
    const n = typeof signed.n === 'number' ? signed.n : 0
    return new Promise((resolve) => {
      const entry = { n, resolve, timer: this.o.clock.setTimeout(() => this.finish('input_failed'), SHELL_INPUT_MS) }
      this.inputs.push(entry)
      this.maxForwardedN = Math.max(this.maxForwardedN, n)
      this.write({ op: 'input', signed_b64url: encodeFrame(signed) })
    })
  }
  resize(cols: number, rows: number) {
    if (this.phase !== 'open') return
    this.write({ op: 'resize', cols: clamp(cols, SHELL_COLS), rows: clamp(rows, SHELL_ROWS) })
  }
  end(why: string) {
    if (this.phase === 'over') return
    if (this.phase === 'open' || this.phase === 'opening')
      this.write({ op: 'close', why: WORD.test(why) ? why : 'closed' })
    this.settle(why, true)
  }

  // ---- the line parser ---------------------------------------------------------------------------------------------

  private write(line: Record<string, unknown>): void {
    if (this.phase === 'over' || this.sock.destroyed) return
    this.sock.write(`${JSON.stringify(line)}\n`)
  }

  private bad(reason: string): void {
    // fixed words and a short reason of ours: never the line, which could be what the shell printed
    this.o.log.warn('shell link: a bad line from the app; the shell is closed', { reason })
    this.finish('socket_closed')
  }

  private onData(d: Buffer): void {
    if (this.phase === 'over') return
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d
    for (;;) {
      const nl = this.buf.indexOf(0x0a)
      if (nl < 0) {
        if (this.buf.length > SHELL_LINE_MAX) this.bad('line too long')
        return
      }
      if (nl > SHELL_LINE_MAX) return void this.bad('line too long')
      const line = this.buf.subarray(0, nl)
      this.buf = this.buf.subarray(nl + 1)
      this.onLine(line)
      if ((this.phase as string) === 'over') return // a line can end the shell
    }
  }

  private onLine(bytes: Buffer): void {
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return void this.bad('not UTF-8')
    }
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      return void this.bad('not JSON')
    }
    const parsed = AppLine.safeParse(json)
    if (!parsed.success) return void this.bad('not a line of the contract')
    const m = parsed.data
    if (this.phase === 'opening') {
      if (m.op === 'closed') return void this.finish(m.why)
      if (m.op !== 'opened') return void this.bad(`${m.op} before opened`)
      if (m.term_id !== this.termId) return void this.bad('opened for another term_id')
      this.cols = m.cols
      this.rows = m.rows
      this.idleS = m.idle_s
      this.maxS = m.max_s
      this.phase = 'open'
      this.o.clock.clearTimeout(this.openTimer)
      this.openTimer = null
      this.opened(this)
      return
    }
    switch (m.op) {
      case 'opened':
        return void this.bad('opened twice')
      case 'closed':
        return void this.finish(m.why)
      case 'out': {
        if (m.at !== this.streamAt) return void this.bad('out is not the next offset')
        const data = termBytes(m.b64)
        this.streamAt += data.length
        if (this.early) this.early.push(data)
        else for (const cb of this.outCbs) cb(data)
        return
      }
      case 'key': {
        if (!this.keyWait) return void this.bad('a key nobody asked for')
        if (m.at < this.streamAt) return void this.bad('key behind the stream')
        const bytes = termBytes(m.b64)
        if (m.at > this.streamAt) {
          this.streamAt = m.at
          for (const cb of this.skipCbs) cb(m.at)
        }
        const k = this.keyWait
        this.keyWait = null
        this.o.clock.clearTimeout(k.timer)
        k.resolve({ at: m.at, bytes })
        return
      }
      case 'input_ack': {
        const next = this.inputs.shift()
        if (!next) return void this.bad('an input_ack nobody waits for')
        this.o.clock.clearTimeout(next.timer)
        if (m.n < this.lastAckN || m.n > this.maxForwardedN) {
          next.resolve(null)
          return void this.bad('input_ack out of range')
        }
        this.lastAckN = m.n
        next.resolve(m.n)
        return
      }
    }
  }

  // ---- ending ------------------------------------------------------------------------------------------------------

  /** The shell is over because of `why`; every waiter is answered and the connection closes. */
  private finish(why: string): void {
    if (this.phase === 'over') return
    const wasOpening = this.phase === 'connecting' || this.phase === 'opening'
    this.settle(why, false)
    if (wasOpening) this.opened({ error: why })
    else this.tell(why)
  }

  /** Ends the link's own state (timers, waiters, the socket); `flush` lets a written `close` line out first. */
  private settle(why: string, flush: boolean): void {
    if (this.phase === 'over') return
    this.phase = 'over'
    this.closedWhy ??= why
    const c = this.o.clock
    c.clearTimeout(this.openTimer)
    if (this.keyWait) {
      c.clearTimeout(this.keyWait.timer)
      this.keyWait.resolve(null)
      this.keyWait = null
    }
    for (const i of this.inputs) {
      c.clearTimeout(i.timer)
      i.resolve(null)
    }
    this.inputs = []
    if (flush && !this.sock.destroyed) this.sock.end(() => this.sock.destroy())
    else this.sock.destroy()
  }

  private tell(why: string): void {
    for (const cb of this.closedCbs.splice(0)) cb(why)
  }
}

/** The opener for the Mac app's shell socket. A socket that is absent, not a socket, another user's, or refusing is `no_mac_app`. */
export function shellOpener(o: ShellOpenerOptions): ShellOpener {
  return (signed, termId) =>
    new Promise((resolve) => {
      const path = o.sockPath()
      try {
        const uid = 'uid' in o ? o.uid : process.getuid?.()
        // the folder the socket sits in must be ours alone: a real folder (not a link), our user's, and writable by nobody else, or
        // another user could swap the socket under it
        const dir = lstatSync(dirname(path))
        const dirUid = 'folderUid' in o ? o.folderUid : uid
        if (!dir.isDirectory() || (dirUid !== undefined && dir.uid !== dirUid) || (dir.mode & 0o022) !== 0)
          return resolve({ error: 'no_mac_app' })
        const st = lstatSync(path)
        if (!st.isSocket() || (uid !== undefined && st.uid !== uid)) return resolve({ error: 'no_mac_app' })
      } catch {
        return resolve({ error: 'no_mac_app' })
      }
      let sock: Socket
      try {
        sock = connect(path)
      } catch {
        return resolve({ error: 'no_mac_app' })
      }
      const link = new ShellLink(sock, o, termId, resolve)
      sock.once('connect', () => link.start(signed))
    })
}
