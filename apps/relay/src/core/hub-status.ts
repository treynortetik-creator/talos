// The `queued` and `working` status rows the relay derives itself: the 30 s "busy with another task" (or "can't reach Claude") timer after the Mac
// takes a message, and the sweeps that put stale rows back to idle. Hub (hub.ts) owns one of these and forwards to it.
import { API_UNREACHABLE_LABEL, type CardT, threadSessionMode } from '@talos-app/protocol'
import { bridgeMainPresence } from './features.ts'
import { errName } from './hub-helpers.ts'
import { type HubDeps, QUEUED_AFTER_MS } from './hub-types.ts'
import { answeredOnMac, forgetNeedsYou, hasOpenCard, judgeAnswer, keepNeedsYou } from './needs-you-kept.ts'
import { mkFrame } from './util.ts'

/** What the status rows use of Hub, and nothing else. */
export type StatusDeps = {
  cfg(): Parameters<typeof threadSessionMode>[0]
  fanOut(frame: Record<string, unknown>): void
  bridgeOnline(): boolean
}

/** A message sent while the beat already says Claude is unreachable gets its row after this, not at 30 s (Main may just have got through). */
export const API_DOWN_GRACE_MS = 3_000
const BUSY_LABEL = 'Busy with another task'
/** The words of a derived `queued` row: Claude cannot be reached (the bridge's beat says so, #1786), or the agent is busy. */
const queuedLabel = (main: string | undefined) => (main === 'api_unreachable' ? API_UNREACHABLE_LABEL : BUSY_LABEL)

export class StatusTimers {
  private queuedTimers = new Map<string, { handle: unknown; threadId: string; startedAt: number }>()
  /** Messages whose `queued` row was raised before their 30 s (the beat said Claude is unreachable), with when their 30 s began. */
  private early = new Map<string, { threadId: string; startedAt: number }>()
  /** Per thread, the messages whose 30 s ran out unseen: the ones a derived `queued` row is standing for. */
  private waitingUnseen = new Map<string, Set<string>>()
  constructor(
    private d: HubDeps,
    private deps: StatusDeps,
  ) {}

  startQueuedTimer(seq: number, type: string): void {
    if (type !== 'message') return
    const ev = this.d.store.getEventBySeq(seq)
    if (!ev) return
    const msgId = String(ev.client_msg_id)
    const threadId = String(ev.thread_id)
    this.dropTimer(msgId)
    const startedAt = this.d.clock.now()
    // the beat already says Claude cannot be reached: a short grace (Main may just have got through), not the full 30 s (#2072)
    const apiDown = bridgeMainPresence(this.d.store).main === 'api_unreachable'
    this.armTimer(msgId, threadId, startedAt, apiDown ? API_DOWN_GRACE_MS : QUEUED_AFTER_MS)
  }
  private armTimer(msgId: string, threadId: string, startedAt: number, delay: number): void {
    this.dropTimer(msgId)
    const handle = this.d.clock.setTimeout(() => {
      this.queuedTimers.delete(msgId)
      const age = this.d.clock.now() - startedAt
      if (age < QUEUED_AFTER_MS) {
        // inside the 30 s the row is only for an unreachable Claude; the beat has since cleared: the 30 s rule again
        if (bridgeMainPresence(this.d.store).main !== 'api_unreachable')
          return this.armTimer(msgId, threadId, startedAt, QUEUED_AFTER_MS - age)
        this.early.set(msgId, { threadId, startedAt })
      }
      try {
        this.raiseQueued(msgId, threadId)
      } catch (e) {
        // a full disk: the row is only a courtesy, and a throw in a timer would end the process
        this.d.log.error({ err: errName(e) }, 'queued status not raised')
      }
    }, delay)
    this.queuedTimers.set(msgId, { handle, threadId, startedAt })
  }
  /** The message's 30 s are up (or the bridge says Claude is unreachable): its derived `queued` row, unless it is settled or Main is stopped. */
  private raiseQueued(msgId: string, threadId: string): void {
    // the bridge's beat says Main is stopped (presence.main): nothing will read the message, and "busy" would be false (#1655)
    if (!this.deps.bridgeOnline() || bridgeMainPresence(this.d.store).main === 'stopped') return
    const got = this.d.store.getMeta(msgId).receipt
    if (got === 'seen' || got === 'not_delivered' || got === 'waiting') return
    const status = {
      thread_id: threadId,
      state: 'queued' as const,
      label: queuedLabel(bridgeMainPresence(this.d.store).main),
      since: new Date(this.d.clock.now()).toISOString(),
    }
    this.d.store.setStatus(status, true)
    const waiting = this.waitingUnseen.get(threadId) ?? new Set<string>()
    waiting.add(msgId)
    this.waitingUnseen.set(threadId, waiting)
    this.deps.fanOut(mkFrame(this.d.clock, 'status', status))
  }
  /**
   * The message is settled: the agent has seen it, or the Mac refused it. Its timer stops, and if its 30 s had already
   * run out, the derived `queued` row it caused goes idle once no other message in the thread is still waiting unseen.
   * Without this a `seen` that came after the 30 s left "Busy with another task" standing until the Mac disconnected.
   */
  clearQueuedTimer(msgId: string): void {
    this.dropTimer(msgId)
    this.early.delete(msgId)
    for (const [threadId, waiting] of this.waitingUnseen) {
      if (!waiting.delete(msgId)) continue
      if (waiting.size === 0) this.clearDerivedQueued(threadId)
      return
    }
  }
  private dropTimer(msgId: string): void {
    const t = this.queuedTimers.get(msgId)
    if (t) this.d.clock.clearTimeout(t.handle)
    this.queuedTimers.delete(msgId)
  }
  /** The beat stopped saying "unreachable": rows raised early for messages still inside their 30 s go back (Main may be about to pick them up). */
  private takeBackEarly(): void {
    const now = this.d.clock.now()
    const touched = new Set<string>()
    for (const [msgId, e] of [...this.early]) {
      this.early.delete(msgId)
      if (now - e.startedAt >= QUEUED_AFTER_MS) continue
      const waiting = this.waitingUnseen.get(e.threadId)
      if (!waiting?.delete(msgId)) continue
      touched.add(e.threadId)
      this.armTimer(msgId, e.threadId, e.startedAt, QUEUED_AFTER_MS - (now - e.startedAt))
    }
    for (const threadId of touched) if (this.waitingUnseen.get(threadId)?.size === 0) this.clearDerivedQueued(threadId)
  }
  /**
   * The bridge's beat changed what Main says (Claude reachable or not): the derived `queued` rows are worded to match. When it
   * now says Claude cannot be reached, a message still inside its 30 s gets its row at once, as its timer would have made it (#2072).
   * Any other word keeps the 30 s rule: when it flips back, a row raised early for a message still inside its 30 s is taken back.
   */
  relabelQueued(): void {
    if (bridgeMainPresence(this.d.store).main === 'api_unreachable') {
      for (const [msgId, t] of [...this.queuedTimers]) {
        this.dropTimer(msgId)
        if (this.d.clock.now() - t.startedAt < QUEUED_AFTER_MS)
          this.early.set(msgId, { threadId: t.threadId, startedAt: t.startedAt })
        this.raiseQueued(msgId, t.threadId)
      }
    } else {
      this.takeBackEarly()
    }
    const label = queuedLabel(bridgeMainPresence(this.d.store).main)
    for (const threadId of this.waitingUnseen.keys()) {
      const cur = this.d.store.getStatus(threadId)
      if (!cur?.derived || cur.state !== 'queued' || cur.label === label) continue
      const status = { thread_id: threadId, state: 'queued' as const, label, since: cur.since }
      this.d.store.setStatus(status, true)
      this.deps.fanOut(mkFrame(this.d.clock, 'status', status))
    }
  }
  /** A reply means the message was handled: a derived `queued` row (ours, not the bridge's) goes idle. */
  clearDerivedQueued(threadId: string): void {
    this.waitingUnseen.delete(threadId)
    const cur = this.d.store.getStatus(threadId)
    if (!cur || !cur.derived || cur.state !== 'queued') return
    this.setIdle(threadId)
  }
  /**
   * A session's turn ended (its `busy` went true -> false): the 'working' rows it owned cannot be true any more, and an
   * interrupted turn (Stop) or a worker that replied without `set_status idle` would leave them standing. `main` owns
   * every thread that is not dedicated; a thread session owns only its own thread.
   */
  settleWorking(scope: 'main' | { thread_id: string }): void {
    const cfg = this.deps.cfg()
    for (const s of this.d.store.allStatuses()) {
      if (s.state !== 'working') continue
      const dedicated = threadSessionMode(cfg, s.thread_id) === 'dedicated'
      if (scope === 'main' ? dedicated : s.thread_id !== scope.thread_id) continue
      this.setIdle(s.thread_id)
    }
  }
  /**
   * The owner dealt with what the agent marked `needs_you` (its `set_status`): an owner message the relay accepted in that
   * thread, or Mark done. The callers run as the frame is taken, so the order is the relay's own: a mark that comes after the
   * message is set after this ran, and stays, whatever the Mac's clock wrote in `since`. Mark done passes the `since` of the
   * mark it was made on, matched as a name and never compared as a time: a newer mark is another one, and stays.
   * A wait of the session itself (sign-in, usage limit, a held start) is in `workers.status`, not here, and ends with its cause.
   */
  clearNeedsYou(threadId: string, since?: string): void {
    forgetNeedsYou(this.d.store, threadId, since)
    const cur = this.d.store.getStatus(threadId)
    if (cur?.state !== 'needs_you') return
    if (since !== undefined && Date.parse(since) !== Date.parse(cur.since)) return
    this.setIdle(threadId)
  }
  /**
   * The owner answered a card in that thread: it ends `needs_you` as a message does, unless another card there still waits for
   * them. Called when the relay takes the tap (app, or a notification's Approve) and when the Mac reports an answer the relay did
   * not take (`cardUpdated`). A permission never counts here: it is not the agent's own question. The mark is kept (needs-you-kept.ts)
   * for `cardJudged` while the Mac has a tap left to judge.
   */
  cardAnswered(card: Pick<CardT, 'thread_id' | 'kind'>, deferred?: Array<() => void>): void {
    if (card.kind === 'permission') return
    const store = this.d.store
    const threadId = card.thread_id
    if (hasOpenCard(store, threadId, this.d.clock.now())) return
    const cur = store.getStatus(threadId)
    if (cur?.state !== 'needs_you') return
    const { derived: _d, ...mark } = cur
    this.setIdle(threadId, () => keepNeedsYou(store, mark), deferred)
  }
  /**
   * The Mac's word on an answered card is in the store (or, with `notTaken`, its answer was refused or never arrived). When the
   * answer decided nothing, the mark it ended is back, on every device. With `deferred`, the send waits for the caller's commit.
   */
  cardJudged(cardId: string, notTaken = false, deferred?: Array<() => void>): void {
    const mark = judgeAnswer(this.d.store, cardId, notTaken)
    if (!mark) return
    this.d.store.setStatus(mark)
    const send = () => this.deps.fanOut(mkFrame(this.d.clock, 'status', mark))
    if (deferred) deferred.push(send)
    else send()
  }
  /**
   * A `card.update` of the Mac is in the store; `before` is the card as it was. Settles the mark an earlier tap ended, and ends one
   * when the Mac reports an answer the relay did not take. Both times are the Mac's here (an app's tap is held to the Mac's clock),
   * and the frame may come late (an outbox sent after a drop), so a mark set after the answer is told by its `since`, and stays.
   */
  cardUpdated(cardId: string, before: CardT | null, deferred: Array<() => void>): void {
    this.cardJudged(cardId, false, deferred)
    const cur = before && this.d.store.getStatus(before.thread_id)
    if (!before || cur?.state !== 'needs_you') return
    const at = answeredOnMac(this.d.store, before, cardId)
    if (at !== null && Date.parse(cur.since) <= Date.parse(at)) this.cardAnswered(before, deferred)
  }
  setIdle(threadId: string, alsoWrite?: () => void, deferred?: Array<() => void>): void {
    const status = { thread_id: threadId, state: 'idle' as const, since: new Date(this.d.clock.now()).toISOString() }
    this.d.store.db.transaction(() => {
      this.d.store.setStatus(status)
      alsoWrite?.()
    })()
    const send = () => this.deps.fanOut(mkFrame(this.d.clock, 'status', status))
    if (deferred) deferred.push(send)
    else send()
  }
  /** The bridge dropped (or a new one authed): 'working' and derived 'queued' rows cannot be true any more. */
  resetStaleStatuses(): void {
    for (const s of this.d.store.allStatuses()) {
      if (s.state === 'working') this.setIdle(s.thread_id)
      else if (s.state === 'queued' && this.d.store.getStatus(s.thread_id)?.derived) this.setIdle(s.thread_id)
    }
  }
  /** The Mac spoke for the thread itself (a `status` frame, a reply): its word replaces anything derived here. */
  clearThreadQueued(threadId: string): void {
    for (const [id, t] of this.queuedTimers) if (t.threadId === threadId) this.dropTimer(id)
    for (const [id, e] of this.early) if (e.threadId === threadId) this.early.delete(id)
    this.waitingUnseen.delete(threadId)
  }
  clearQueuedTimers(): void {
    for (const id of [...this.queuedTimers.keys()]) this.dropTimer(id)
    this.early.clear()
    this.waitingUnseen.clear()
  }
}
