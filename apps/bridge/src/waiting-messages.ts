// Ported from t3code apps/web/src/components/chat/QueuedRunsControl.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Behaviour only: a message still waiting can be edited or removed until the agent has it. T3 queues runs; here a message waits in one
// of two places on the Mac, and the agent takes it from there itself (`read_inbound`):
//   - a thread's own session: its route row, until the session (or Main) claims it (worker/store.ts);
//   - Main on the SDK, or Main while it changes how it runs: its inbox row, until a read takes it (main-inbound.ts).
// Main's messages that were first routed to a thread's own session keep their route row, which cards send again from: it is a second copy.
// Each change is one database transaction over every copy and the stored history, and only matches rows nobody has taken. So a read racing
// it either gets the new words or wins, the owner is told which, and no copy keeps the old words. A message that went straight into a
// session is never listed.
// The request is the owner's own signed frame, checked and used once like every signed read (inbound-reads.ts).
import {
  type FrameOf,
  neutralizeControlTags,
  WAITING_MAX,
  WAITING_WORDING,
  type WaitingResultFrame,
} from '@talos-app/protocol'
import type { z } from 'zod'
import { type BridgeContext, postSystemNotice, threadRef } from './context.ts'
import { changeWaitingForMain, waitingForMain } from './main-inbound.ts'
import type { Notification } from './notify.ts'
import { askedAgain } from './router/update-resend.ts'
import { ReadError } from './v2-seams.ts'
import { WORKER_KINDS } from './worker/busy-line.ts'
import type { WorkerStore } from './worker/store.ts'

type Result = Pick<z.infer<typeof WaitingResultFrame>, 'thread_id' | 'items' | 'outcome'>
/** One row on the Mac that holds the words of a waiting message. */
type Copy = {
  note: Notification
  /** Main's inbox holds the text with control tags already made harmless; a route row holds it as written (its read does that). */
  words(text: string): string
  /** Puts `n` in its place, or takes it out (null). False: the agent has it. */
  change(n: Notification | null): boolean
}
/** A message that waits, with every row that holds its words (never none). */
type Waiting = { id: string; copies: Copy[] }

/** Thrown inside the transaction to undo it: a copy was taken meanwhile. */
class Taken extends Error {}

/** The owner's own typed message, never a copy Talos sent again (the agent may have acted on the first one). */
const own = (n: Notification, thread: string): boolean =>
  n.meta.trust === 'owner' &&
  WORKER_KINDS.has(n.meta.kind ?? '') &&
  n.meta.thread_id === thread &&
  !n.meta.redelivered &&
  !!n.meta.message_id

/**
 * The notification with the owner's words `from` replaced by `to`; everything Talos added around them stays. Undefined when the words are
 * not where `textNotification` (notify.ts) puts them, when there are none (only files), or for a Run tap, whose words are the approved command.
 */
export function withNewWords(n: Notification, from: string, to: string): Notification | undefined {
  if (!from.trim() || n.meta.run !== undefined) return undefined
  let at = 0
  // one line each, before the words: written earlier, and what it replies to
  for (const line of [n.meta.written_at, n.meta.reply_to]) {
    if (line === undefined) continue
    at = n.content.indexOf('\n', at) + 1
    if (at === 0) return undefined
  }
  const end = at + from.length
  if (!n.content.startsWith(from, at) || (end < n.content.length && n.content[end] !== '\n')) return undefined
  return { content: n.content.slice(0, at) + to + n.content.slice(end), meta: n.meta }
}

export class WaitingMessages {
  constructor(
    private readonly ctx: BridgeContext,
    private readonly store: WorkerStore,
  ) {}

  /** A recent delivery is still pending. An offer waiting for the owner is no longer being delivered. */
  hasDelivery(): boolean {
    try {
      const now = this.ctx.clock.now()
      const since = now - 15 * 60_000
      return (
        this.store.hasWaiting(since, now) ||
        !!this.ctx.store.db
          .query(
            `SELECT 1 FROM main_inbound WHERE batch_id IS NULL AND was_claimed IS NULL
             AND COALESCE(arrived_at, owner_at) BETWEEN ? AND ? LIMIT 1`,
          )
          .get(since, now)
      )
    } catch {
      return false
    }
  }

  private waiting(thread: string): Waiting[] {
    const { ctx, store } = this
    const found = new Map<string, Copy[]>()
    for (const r of store.allUnclaimed()) {
      if (!own(r.notification, thread)) continue
      const change = (n: Notification | null) =>
        n ? store.rewrite(r.message_id, n) : store.withdraw(r.message_id, ctx.clock.now())
      found.set(r.message_id, [{ note: r.notification, words: (text) => text, change }])
    }
    for (const r of waitingForMain(ctx.store.db)) {
      const id = r.notification.meta.message_id
      if (!id || !own(r.notification, thread)) continue
      const copies = found.get(id) ?? []
      copies.push({
        note: r.notification,
        words: neutralizeControlTags,
        change: (n) => changeWaitingForMain(ctx.store.db, r.id, n),
      })
      found.set(id, copies)
      const route = copies.length === 1 ? store.route(id) : undefined
      if (!route) continue
      // a session has it, or the hand-over to Main may still be repeated from this row: no longer the owner's to change
      if (!store.handedToMain(id)) found.delete(id)
      else
        copies.push({
          note: route.notification,
          words: (text) => text,
          change: (n) => store.changeHanded(id, n, ctx.clock.now()),
        })
    }
    // a copy the owner had sent again (update-resend.ts) carries the words on its own: changing the first would not take them back
    return [...found].filter(([id]) => !askedAgain(ctx.store, id)).map(([id, copies]) => ({ id, copies }))
  }

  /** What each copy of the message becomes; undefined when one of them cannot be edited. */
  private rewritten(w: Waiting, to: string): Notification[] | undefined {
    const text = this.ctx.store.getMessage(w.id)?.text
    if (text === undefined) return undefined
    const out: Notification[] = []
    for (const c of w.copies) {
      const n = withNewWords(c.note, c.words(text), c.words(to))
      if (!n) return undefined
      out.push(n)
    }
    return out
  }

  /** Every copy and the stored history in one step. False: the agent has it, and nothing changed. */
  private apply(w: Waiting, next: Notification[] | null, history: () => void): boolean {
    try {
      this.ctx.store.db
        .transaction(() => {
          for (const [i, c] of w.copies.entries()) if (!c.change(next?.[i] ?? null)) throw new Taken()
          history()
        })
        .immediate()
      return true
    } catch (e) {
      if (e instanceof Taken) return false
      throw e
    }
  }

  private answer(thread: string, outcome?: Result['outcome']): Result {
    const items = this.waiting(thread)
      .slice(0, WAITING_MAX)
      .map((w) => ({ message_id: w.id, editable: this.rewritten(w, 'x') !== undefined }))
    return { thread_id: thread, items, ...(outcome ? { outcome } : {}) }
  }

  async handle(f: FrameOf<'waiting.request'>): Promise<Result> {
    const { ctx } = this
    const thread = f.thread_id
    if (f.op === 'list') return this.answer(thread)
    // stopping: what is taken is being given back or handed over, so nothing is decided here
    if (ctx.closing || !f.message_id) throw new ReadError('internal', WAITING_WORDING.notReady)
    const id = f.message_id
    const text = f.op === 'replace' ? (f.text ?? '') : undefined
    if (text !== undefined && !text.trim()) throw new ReadError('bad_frame', WAITING_WORDING.empty)
    const w = this.waiting(thread).find((x) => x.id === id)
    const before = ctx.store.getMessage(id)
    if (!w) {
      if (before?.thread_id !== thread) return this.answer(thread, 'gone')
      // the answer to this very edit can get lost: the words are in place, so say so, or the owner sends them a second time
      return this.answer(thread, before.edited_at && before.text === text ? 'done' : 'taken')
    }
    let next: Notification[] | null = null
    if (text !== undefined) {
      next = this.rewritten(w, text) ?? null
      if (!next || !before) throw new ReadError('bad_frame', WAITING_WORDING.notEditable)
    }
    const agent = ctx.config.config.agent.name
    const history = () => {
      if (text === undefined) ctx.store.deleteMessage(id)
      else if (before) ctx.store.addMessage({ ...before, text, edited_at: new Date(ctx.clock.now()).toISOString() })
    }
    if (!this.apply(w, next, history)) return this.answer(thread, 'taken')
    if (next?.[0]) ctx.seen.rewritten(next[0])
    else ctx.seen.withdrawn(thread, id)
    // the row every device applies (a caught-up one too); a post that fails is logged there and the change itself stands
    await postSystemNotice(ctx, text === undefined ? WAITING_WORDING.withdrawn(agent) : WAITING_WORDING.edited(agent), {
      thread: threadRef(ctx, thread),
      silent: true,
      waitingChange: { message_id: id, ...(text === undefined ? {} : { text }) },
    })
    return this.answer(thread, 'done')
  }
}
