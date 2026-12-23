// The agent's reply as it is being written, on its way to the app (#1720). The supervisor keeps `threads/main.reply-live.json` up to date
// (sdk-thread/live-reply.ts); this feed watches that file and sends the ephemeral frame `reply.partial` with the text so far. It runs only
// when the relay lists REPLY_PARTIAL_FEATURE in its `ready` and Main is on the SDK.
//   - Not too often: every 250 ms, and slower for long text (about 1 s at 20,000 characters). Past 32,000 characters it stops updating.
//   - Nothing late: once a reply for a thread has been sent, no partial of an earlier start goes out any more, so no ghost follows the
//     real message. When the reply tool is refused, or the file goes without a reply, the app is told `gone`.
//   - A thread that is unknown or archived (the reply tool would refuse it) gets nothing.
import { type FSWatcher, mkdirSync, watch } from 'node:fs'
import { join } from 'node:path'
import { REPLY_PARTIAL_CHARS_MAX, REPLY_PARTIAL_FEATURE } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import * as frames from '../frames-out.ts'
import { readLiveReply } from '../sdk-thread/live-reply.ts'

export const LIVE_REPLY_FILE = 'main.reply-live.json'
/** The least time between two updates, and what long text adds up to 1,000 ms at 20,000 characters. */
export const LIVE_REPLY_SEND_MS = 250
const LONG_TEXT = 20_000

/** How long to wait after an update that carried `chars` characters before the next one goes out. */
export const sendEveryMs = (chars: number): number =>
  Math.round(LIVE_REPLY_SEND_MS + (Math.min(chars, LONG_TEXT) / LONG_TEXT) * (1000 - LIVE_REPLY_SEND_MS))

type Shown = { key: string; thread: string; text: string; at: number }

export class LiveReplyFeed {
  private features: readonly string[] = []
  /** What the app is showing, by thread: a message may hold replies to two threads, and each is withdrawn on its own. */
  private readonly shown = new Map<string, Shown>()
  private readonly sentAt = new Map<string, number>()
  private readonly refused = new Set<string>()
  private watcher: FSWatcher | undefined
  private timer: unknown

  constructor(private readonly ctx: BridgeContext) {}

  /** The relay's `ready.features`: starts or stops the watching. */
  setRelayFeatures(features: readonly string[]): void {
    this.features = features
    this.shown.clear()
    if (this.on) this.watch()
    else this.stop()
  }

  /** The one gate: a live bridge on the SDK, whose relay passes the frame on. */
  get on(): boolean {
    return this.ctx.mode === 'live' && this.ctx.env?.mainSdk === true && this.features.includes(REPLY_PARTIAL_FEATURE)
  }

  /** A reply for `thread` is being sent: nothing that began before now is shown for it any more, and the app is not told `gone`. */
  noteReplySent(thread: string): void {
    this.sentAt.set(thread, this.ctx.clock.now())
    this.shown.delete(thread)
  }

  /** The reply tool refused a call for `thread` (when it said which): what was being written there will not become a message. */
  noteReplyRefused(thread: string | undefined): void {
    if (thread === undefined) return
    const f = readLiveReply(this.ctx.paths.home)
    const key = this.shown.get(thread)?.key ?? (f?.thread === thread ? f.key : undefined)
    if (key !== undefined) this.refused.add(key)
    this.gone(thread)
  }

  /**
   * The slow look on the bridge's poll, in case the watcher missed a change. It also says it again while the file still holds what is
   * shown: the app drops a row that hears nothing for 20 s, and a finished text waits for files or audio longer than that. Never throws.
   */
  tick(): void {
    this.look(true)
  }

  stop(): void {
    this.watcher?.close()
    this.watcher = undefined
    this.cancelTimer()
    this.shown.clear()
  }

  private watch(): void {
    if (this.watcher) return
    const dir = join(this.ctx.paths.home, 'threads')
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      this.watcher = watch(dir, { persistent: false }, (_ev, name) => {
        if (name === null || String(name).startsWith('main.reply-live')) this.look()
      })
      this.watcher.on('error', () => this.stop()) // the slow look on the poll still works, and the next ready starts it again
    } catch (e) {
      this.ctx.log.warn('live reply not watched', { error: (e as Error).message })
    }
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) this.ctx.clock.clearTimeout(this.timer)
    this.timer = undefined
  }

  private send(r: { thread: string; key: string; text: string; state: 'writing' | 'gone' }): void {
    this.ctx.transport.sendEphemeral(frames.replyPartialFrame(this.ctx.clock.now(), r))
  }

  /** The app is told the row of `thread` (every row, without one) is gone, once, if it was shown one. */
  private gone(thread?: string): void {
    this.cancelTimer()
    for (const [t, s] of [...this.shown]) {
      if (thread !== undefined && t !== thread) continue
      this.shown.delete(t)
      this.send({ thread: t, key: s.key, text: '', state: 'gone' })
    }
  }

  private threadOk(id: string): boolean {
    const t = this.ctx.config.thread(id)
    return t !== undefined && !t.archived
  }

  private look(again = false): void {
    if (!this.on) return
    try {
      const f = readLiveReply(this.ctx.paths.home)
      if (!f) {
        this.gone()
        return
      }
      // a reply of that thread went out after this one began, or the tool refused it: the file is old news
      if (this.refused.has(f.key) || f.started_at <= (this.sentAt.get(f.thread) ?? Number.NEGATIVE_INFINITY)) {
        if (this.shown.get(f.thread)?.key === f.key) this.shown.delete(f.thread)
        return
      }
      if (!this.threadOk(f.thread)) {
        this.gone(f.thread)
        return
      }
      if (f.text.length > REPLY_PARTIAL_CHARS_MAX) return // too long to keep updating; the real message follows
      const s = this.shown.get(f.thread)
      if (s?.key === f.key && s.text === f.text && !again) return
      const now = this.ctx.clock.now()
      const wait = s?.key === f.key && !f.done ? s.at + sendEveryMs(s.text.length) - now : 0
      if (wait > 0) {
        if (this.timer === undefined)
          this.timer = this.ctx.clock.setTimeout(() => {
            this.timer = undefined
            this.look()
          }, wait)
        return
      }
      this.cancelTimer()
      this.shown.set(f.thread, { key: f.key, thread: f.thread, text: f.text, at: now })
      this.send({ thread: f.thread, key: f.key, text: f.text, state: 'writing' })
    } catch (e) {
      this.ctx.log.warn('live reply not sent', { error: (e as Error).message })
    }
  }
}
