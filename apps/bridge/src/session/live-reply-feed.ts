// The agent's reply as it is being written, on its way to the app (#1720). The supervisor keeps one small file per session that writes
// (Main's, and each SDK thread's own: sdk-thread/live-reply.ts); this feed watches their folder, with one watcher, and sends the ephemeral
// frame `reply.partial` with the text so far. It runs only when the relay lists REPLY_PARTIAL_FEATURE in its `ready`; Main's file counts
// only when Main is on the SDK.
//   - Not too often: every 250 ms, and slower for long text (about 1 s at 20,000 characters). Past 32,000 characters it stops updating.
//   - Only what was added goes out once the relay has said which conversations are open (`reply.open`), and the open ones more
//     often: every 150 ms, slower for long text (400 ms at 20,000 characters), which is more work for a phone to draw. The whole text goes
//     first, after each `reply.open`, when a frame was not sent, when the text did not just grow, and every WHOLE_EVERY_MS, so an app that
//     missed a piece has it right again.
//   - Nothing late: once a reply for a thread has been sent, no partial of an earlier start goes out any more, so no ghost follows the
//     real message. When the reply tool is refused, or the file goes without a reply, the app is told `gone`.
//   - A thread that is unknown or archived (the reply tool would refuse it) gets nothing, and a thread's session is shown only where the
//     hub would let it post (its own thread, and the sub-threads it answers).
//   - One row per thread: the writer that has it keeps it until its reply is sent or withdrawn. A file whose supervisor died is old news.
import { mkdirSync, watch } from 'node:fs'
import { join } from 'node:path'
import {
  leadPostThreads,
  PromptSuggestion,
  REPLY_PARTIAL_CHARS_MAX,
  REPLY_PARTIAL_FEATURE,
  REPLY_PIECES_FEATURE,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import * as frames from '../frames-out.ts'
import { openWatch } from '../fs-watch.ts'
import { pidAlive } from '../main-wake.ts'
import { LIVE_REPLY_EVERY_MS, liveReplyOwner, readLiveReply, threadLiveReplyOwners } from '../sdk-thread/live-reply.ts'

/** The least time between two updates, and what long text adds up to 1,000 ms at 20,000 characters. */
export const LIVE_REPLY_SEND_MS = 250
const LONG_TEXT = 20_000
/** While pieces go out, the whole text goes this often. */
export const WHOLE_EVERY_MS = 5000

/** How long to wait after an update that brought the text to `chars` characters before the next one goes out; `live`: it is open on a screen. */
export const sendEveryMs = (chars: number, live = false): number => {
  const [least, most] = live ? [LIVE_REPLY_EVERY_MS, 400] : [LIVE_REPLY_SEND_MS, 1000]
  return Math.round(least + (Math.min(chars, LONG_TEXT) / LONG_TEXT) * (most - least))
}

/**
 * `from`: whose file it was read from ('' Main, else the thread whose session writes). `id`: the frame that brought the app to `text`, or ''
 * when the next one must be whole. `wholeAt`: when the last whole one went.
 */
type Shown = { key: string; from: string; text: string; at: number; id: string; wholeAt: number }

export class LiveReplyFeed {
  private features: readonly string[] = []
  /** What the app is showing, by thread: a message may hold replies to two threads, and each is withdrawn on its own. */
  private readonly shown = new Map<string, Shown>()
  /** The conversations open on a screen; undefined: everything goes whole (the relay said nothing, or an app on screen takes no pieces). */
  private open: ReadonlySet<string> | undefined
  /** The relay answered on this connection: it need not be told again that this bridge sends pieces. */
  private heard = false
  private readonly sentAt = new Map<string, number>()
  private readonly offered = new Map<string, string>()
  private readonly refused = new Set<string>()
  private watcher: { close(): void } | undefined
  /** The wait before the next update, by whose file it is: each thread is slowed on its own. */
  private readonly timers = new Map<string, unknown>()

  constructor(private readonly ctx: BridgeContext) {}

  /** The relay's `ready.features`: starts or stops the watching. */
  setRelayFeatures(features: readonly string[]): void {
    this.features = features
    this.shown.clear()
    this.open = undefined // a new connection: the relay says it again
    this.heard = false
    if (this.on) this.watch()
    else this.stop()
  }

  /** The relay's `reply.open`. An app that just came on screen holds no text, so the next one goes whole. */
  setOpen(threads: readonly string[], whole: boolean): void {
    this.heard = true
    this.open = whole ? undefined : new Set(threads)
    for (const s of this.shown.values()) s.id = ''
    for (const from of [...this.timers.keys()]) this.cancelTimer(from) // it may be a long wait for what is open now
    this.look()
  }

  /** The one gate: a live bridge whose relay passes the frame on. */
  get on(): boolean {
    return this.ctx.mode === 'live' && this.features.includes(REPLY_PARTIAL_FEATURE)
  }

  private get mainOn(): boolean {
    return this.ctx.env?.mainSdk === true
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
    this.gone({ thread })
  }

  /**
   * The slow look on the bridge's poll, in case the watcher missed a change. It also says it again while the file still holds what is
   * shown: the app drops a row that hears nothing for 20 s, and a finished text waits for files longer than that. Never throws.
   */
  tick(): void {
    this.look(true)
  }

  stop(): void {
    this.watcher?.close()
    this.watcher = undefined
    for (const from of [...this.timers.keys()]) this.cancelTimer(from)
    this.shown.clear()
  }

  private watch(): void {
    if (this.watcher) return
    const dir = join(this.ctx.paths.home, 'threads')
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 }) // at once: only the watch waits for its turn
    } catch (e) {
      this.ctx.log.warn('live reply not watched', { error: (e as Error).message })
      return
    }
    let failed = false
    const open = () => {
      try {
        const w = watch(dir, { persistent: false }, (_ev, name) => {
          if (name === null) return this.look()
          const from = liveReplyOwner(String(name))
          if (from !== null) this.lookAt(from)
        })
        w.on('error', () => this.stop()) // the slow look on the poll still works, and the next ready starts it again
        return w
      } catch (e) {
        failed = true // the next ready tries again
        this.ctx.log.warn('live reply not watched', { error: (e as Error).message })
        return { close() {} }
      }
    }
    this.watcher = openWatch(this.ctx.watches, open, () => {
      if (failed) this.watcher = undefined
      this.look()
    })
  }

  private cancelTimer(from: string): void {
    const timer = this.timers.get(from)
    if (timer !== undefined) this.ctx.clock.clearTimeout(timer)
    this.timers.delete(from)
  }

  /** The id of the frame, or '' when it did not go out. */
  private send(r: Parameters<typeof frames.replyPartialFrame>[1]): string {
    const frame = frames.replyPartialFrame(this.ctx.clock.now(), r)
    return this.ctx.transport.sendEphemeral(frame) === false ? '' : frame.id
  }

  /** The app is told a row is gone, once, if it was shown one: the row of `thread`, or every row read from `from`'s file. */
  private gone(which: { thread: string } | { from: string }): void {
    for (const [t, s] of [...this.shown]) {
      if ('thread' in which ? t !== which.thread : s.from !== which.from) continue
      this.cancelTimer(s.from)
      this.shown.delete(t)
      this.send({ thread: t, key: s.key, text: '', state: 'gone' })
    }
  }

  private threadOk(id: string): boolean {
    const t = this.ctx.config.thread(id)
    return t !== undefined && !t.archived
  }

  /** Every file there is, and every one a shown row came from (it may be gone now). */
  private look(again = false): void {
    if (!this.on) return
    const from = new Set([...this.shown.values()].map((r) => r.from))
    if (this.mainOn) from.add('')
    for (const t of threadLiveReplyOwners(this.ctx.paths.home)) from.add(t)
    for (const f of from) this.lookAt(f, again)
  }

  private lookAt(from: string, again = false): void {
    if (!this.on || (from === '' && !this.mainOn)) return
    try {
      const f = readLiveReply(this.ctx.paths.home, from)
      if (!f || (f.pid !== undefined && !pidAlive(f.pid))) {
        this.gone({ from })
        return
      }
      if (f.suggestion !== undefined) {
        if (
          this.ctx.config.config.prompt_suggestions !== true ||
          this.offered.get(f.thread) === f.key ||
          !this.sentAt.has(f.thread) ||
          this.ctx.config.anotherAgents(f.thread) ||
          !this.threadOk(f.thread) ||
          (from && !leadPostThreads(this.ctx.config.config, from).includes(f.thread))
        )
          return
        const message = this.ctx.store.getMessage(f.key)
        if (message?.author !== 'agent' || message.thread_id !== f.thread || message.choices) return
        const suggestion = PromptSuggestion.safeParse(f.suggestion)
        if (!suggestion.success) return
        this.offered.set(f.thread, f.key)
        const gone = frames.replyPartialFrame(this.ctx.clock.now(), {
          thread: f.thread,
          key: f.key,
          text: '',
          state: 'gone',
        })
        this.ctx.transport.sendEphemeral({ ...gone, suggestion: suggestion.data })
        return
      }
      // a reply of that thread went out after this one began, or the tool refused it: the file is old news
      if (this.refused.has(f.key) || f.started_at <= (this.sentAt.get(f.thread) ?? Number.NEGATIVE_INFINITY)) {
        if (this.shown.get(f.thread)?.key === f.key) this.shown.delete(f.thread)
        return
      }
      // a thread's session is shown only where its reply would be taken (hub/worker-fence.ts)
      const may = from === '' || leadPostThreads(this.ctx.config.config, from).includes(f.thread)
      const open = this.threadOk(f.thread)
      const holder = this.shown.get(f.thread)
      if (holder && holder.from !== from && open) return // two writers: the row stays with the one that has it
      if (!may || !open) {
        if (holder) this.gone({ thread: f.thread }) // archived, or its own session switched off, while it was written
        return
      }
      if (f.text.length > REPLY_PARTIAL_CHARS_MAX) return // too long to keep updating; the real message follows
      const live = this.open?.has(f.thread) === true
      if (holder?.key === f.key && holder.text === f.text && !again && !(live && !holder.id)) return
      const now = this.ctx.clock.now()
      const wait = holder?.key === f.key && !f.done ? holder.at + sendEveryMs(holder.text.length, live) - now : 0
      if (wait > 0) {
        if (!this.timers.has(from))
          this.timers.set(
            from,
            this.ctx.clock.setTimeout(() => {
              this.timers.delete(from)
              this.lookAt(from)
            }, wait),
          )
        return
      }
      this.cancelTimer(from)
      const had =
        this.open &&
        holder?.id &&
        holder.key === f.key &&
        f.text.startsWith(holder.text) &&
        now - holder.wholeAt < WHOLE_EVERY_MS
          ? holder
          : undefined
      const id = this.send({
        thread: f.thread,
        key: f.key,
        text: f.text.slice(had?.text.length ?? 0),
        state: 'writing',
        ...(had ? { onto: had.id } : { pieces: !this.heard && this.features.includes(REPLY_PIECES_FEATURE) }),
      })
      this.shown.set(f.thread, { key: f.key, from, text: f.text, at: now, id, wholeAt: had?.wholeAt ?? now })
    } catch (e) {
      this.ctx.log.warn('live reply not sent', { error: (e as Error).message })
    }
  }
}
