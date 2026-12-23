// Asking the relay again, by id, for a consumable frame whose hand-over failed (docs: issue #1910).
// The relay already holds such a frame as `delivered` and re-sends it only on the next hello, which on a steady link can be days
// away. So after a pause the bridge sends a `replay.request`. The pause doubles from 30 s to 10 min and stays there until the frame
// is handed over (Inbound.done) or is found already seen (the relay then gets `consumed`). One timer serves every failed id, and the
// ids go out up to 200 to a request, so hundreds of failures cost a few frames, not hundreds of timers.
//
// An owner message is not asked for without end: after GIVE_UP_TRIES failures over at least GIVE_UP_AFTER_MS it is `spent`, and the
// owner is told which one it was and how to send it again (inbound-give-up.ts). Other frames (a card tap, a share, an event) keep
// being asked for.
//
// Order matters inside one thread ("use the blue one", "no, the red one"), so:
//   - the failed messages of a thread are asked for together, in the relay's order, whenever one of them is due;
//   - a message that comes while an earlier one of its thread is still failed waits behind it (`mustWait`), and the earlier one is
//     asked for at once. A message that waits is itself waited for by the ones after it, also while it is being asked for again.
//     It waits at most HOLD_MS: one message that never goes through must not silence the thread;
//   - a waiting message is handed over at once, from memory, when the owner next acts on its session: a stop sent after a message
//     must stop that message's turn (`waiting`, Inbound.releaseHeld).
import type { BridgeContext } from './context.ts'
import { replayRequestFrame } from './frames-out.ts'
import type { Item } from './inbound-shared.ts'

const BASE_MS = 30_000
const CAP_MS = 10 * 60_000
/** An owner message is given up after this many failed hand-overs, and never before GIVE_UP_AFTER_MS (reconnects retry quickly). */
export const GIVE_UP_TRIES = 12
export const GIVE_UP_AFTER_MS = 60 * 60_000
/** The longest a message waits for an earlier failed one of its thread. */
export const HOLD_MS = 2 * 60_000
/** Most failed ids remembered; past it the oldest waits for the next hello like any frame the relay still holds. */
const KEEP = 500
/** The relay takes at most this many ids in one replay.request. */
const IDS_MAX = 200

type Entry = {
  /** How often its pause ran out: the next pause doubles with it. */
  n: number
  due: number
  queued: boolean
  /** Asked for ahead of its pause (askNow): that ask does not make the next pause longer. */
  nudged?: boolean
  /** Failed hand-overs. 0: it never failed, it only waits behind an earlier message. */
  fails: number
  /** When the first hand-over failed, and the place of the last failure among all failures (`failures`). */
  firstFail: number
  lastFail: number
  /** The owner message it carries: its thread, and its place in the relay's order. */
  thread?: string | undefined
  seq?: number | undefined
  /** Since when it waits behind an earlier message, and how many failures there had been by then. */
  heldAt?: number
  heldAfter?: number
  /** The waiting message itself, while its last hand-over ended in a wait and not in a failure. */
  item?: Item | undefined
}

export const seqOf = (it: Item): number | undefined => {
  const seq = (it.raw?.relay as { seq?: unknown } | undefined)?.seq
  return typeof seq === 'number' ? seq : undefined
}

export class ReAsk {
  private readonly entries = new Map<string, Entry>()
  private timer: unknown
  private timerAt = 0
  private failures = 0

  constructor(
    private readonly o: {
      ctx: () => Pick<BridgeContext, 'clock' | 'closing' | 'store' | 'transport'>
      consumable: (type: string) => boolean
      /** A frame the peer-list hold (inbound-peer.ts retryHeld) already asks for: one asker per frame. */
      held: (id: string) => boolean
      /** A frame being handled right now: not asked for, looked at again 30 s later. */
      inflight: (id: string) => boolean
      /** The agent already has it (or the owner was told it will not get it): only its ack is missing, so nothing waits behind it. */
      settled?: (id: string) => boolean
    },
  ) {}

  /** These frames' hand-over just failed: ask for them again after the next pause. Does nothing once the bridge is closing. */
  ask(items: Item[]): void {
    const ctx = this.o.ctx()
    if (ctx.closing || ctx.store.closed) return
    const now = ctx.clock.now()
    for (const it of items) {
      const id = it.frame.id
      if (!this.o.consumable(it.frame.type) || this.o.held(id)) continue
      const had = this.entries.get(id)
      const n = had?.n ?? 0
      this.put(id, {
        ...had,
        n,
        due: now + Math.min(BASE_MS * 2 ** n, CAP_MS),
        queued: true,
        fails: (had?.fails ?? 0) + 1,
        firstFail: had?.fails ? had.firstFail : now,
        lastFail: ++this.failures,
        thread: it.message?.thread_id ?? (it.frame.type === 'message' ? it.frame.thread_id : had?.thread),
        seq: had?.seq ?? seqOf(it), // its first place: a copy that comes with a later one is still the earlier message
        item: undefined, // tried and failed: from here on it is a failed message, no longer one that only waits
      })
    }
    this.arm()
  }

  private put(id: string, e: Entry): void {
    this.entries.delete(id) // re-inserted last: the oldest entry is the first to go when the map is full
    this.entries.set(id, e)
    while (this.entries.size > KEEP) this.entries.delete(this.entries.keys().next().value as string)
  }

  /** How many hand-overs of this owner message failed, once that is enough to give it up; undefined while it is still retried. */
  spent(it: Item): number | undefined {
    const e = this.entries.get(it.frame.id)
    // a `message` frame that fails before it is taken up (its owner check throws) is spent too
    if (!(it.message || it.frame.type === 'message') || !e || e.fails < GIVE_UP_TRIES) return undefined
    // the size of the gap, whichever way: a clock set back must not start the hour again
    return Math.abs(this.o.ctx().clock.now() - e.firstFail) >= GIVE_UP_AFTER_MS ? e.fails : undefined
  }

  /**
   * Must this owner message wait, because an earlier one of its thread failed, or waits itself, and is still to come? If so it is
   * asked for again, together with the earlier one. It waits while that one waits, failed only a short time ago, or was not tried
   * since this one came; never past HOLD_MS. A frame with no place in the relay's order never waits.
   */
  mustWait(it: Item): boolean {
    const ctx = this.o.ctx()
    const id = it.frame.id
    const mine = this.entries.get(id)
    const seq = mine?.seq ?? seqOf(it)
    const thread = it.message?.thread_id
    if (seq === undefined || thread === undefined || ctx.closing || ctx.store.closed) return false
    const now = ctx.clock.now()
    const heldAt = mine?.heldAt ?? now
    const heldAfter = mine?.heldAfter ?? this.failures
    const near = (at: number) => Math.abs(now - at) < HOLD_MS // a clock set back ends the wait, it never stretches it
    const ahead = [...this.entries].filter(
      ([k, e]) => k !== id && e.thread === thread && e.seq !== undefined && e.seq < seq && !this.o.settled?.(k),
    )
    const waits = (e: Entry) => e.item !== undefined && e.heldAt !== undefined && near(e.heldAt)
    if (!near(heldAt)) {
      // asked for, and it did not come back in all that time: the relay no longer has it, and the next message must not wait for it too
      for (const [k, e] of ahead)
        if (e.fails > 0 && !e.queued && e.lastFail <= heldAfter && !this.o.inflight(k)) this.entries.delete(k)
      return false
    }
    if (!ahead.some(([, e]) => waits(e) || (e.fails > 0 && (near(e.firstFail) || e.lastFail <= heldAfter))))
      return false
    this.put(id, {
      ...(mine ?? { n: 0, fails: 0, firstFail: now, lastFail: 0 }),
      due: heldAt + HOLD_MS,
      queued: true,
      thread,
      seq,
      heldAt,
      heldAfter,
      item: it,
    })
    // the first time only: the cause may be gone, so the earlier ones are tried now and not at the end of their pause
    if (mine?.heldAt === undefined) this.askNow(ahead.map(([k]) => k))
    this.arm()
    return true
  }

  /** The messages that wait behind an earlier one, in the relay's order: those of `mine` threads the relay took before `before`. */
  waiting(mine: (thread: string) => boolean, before?: number): Item[] {
    const out: Array<{ seq: number; item: Item }> = []
    for (const [id, { item, thread, seq = 0 }] of this.entries)
      if (
        item &&
        thread !== undefined &&
        (before === undefined || seq < before) &&
        mine(thread) &&
        !this.o.settled?.(id)
      )
        out.push({ seq, item })
    return out.sort((a, b) => a.seq - b.seq).map((w) => w.item)
  }

  /** These ids are asked for at once, with the rest of their thread; their pauses stay as long as they were. */
  private askNow(ids: string[]): void {
    const now = this.o.ctx().clock.now()
    for (const id of ids) {
      const e = this.entries.get(id)
      if (e?.queued) this.entries.set(id, { ...e, nudged: true, due: now })
    }
  }

  /** The id is settled (handed over, answered as seen, or now asked for by the peer-list hold): nothing more to ask for here. */
  settle(id: string): void {
    const thread = this.entries.get(id)?.thread
    this.entries.delete(id)
    if (thread === undefined) return
    // what waited behind it is asked for now, not at the end of its wait (it waits again if another earlier one is still to come)
    this.askNow([...this.entries].filter(([, e]) => e.thread === thread && e.heldAt !== undefined).map(([k]) => k))
    this.arm()
  }

  private arm(): void {
    const ctx = this.o.ctx()
    let first = Number.POSITIVE_INFINITY
    const now = ctx.clock.now()
    // a clock set back must not push a retry out by more than the cap (and a huge wait would overflow the timer into a tight loop)
    for (const e of this.entries.values()) {
      if (!e.queued) continue
      if (e.due > now + CAP_MS) e.due = now + CAP_MS
      if (e.due < first) first = e.due
    }
    if (this.timer !== undefined && this.timerAt <= first) return
    if (this.timer !== undefined) ctx.clock.clearTimeout(this.timer)
    this.timer = undefined
    if (first === Number.POSITIVE_INFINITY) return
    this.timerAt = first
    this.timer = ctx.clock.setTimeout(() => this.fire(), Math.max(0, first - now))
  }

  private fire(): void {
    const ctx = this.o.ctx()
    this.timer = undefined
    if (ctx.closing || ctx.store.closed) return // closing: no request and no new timer
    const now = ctx.clock.now()
    // a thread's messages go together, so the ones that failed at different times come back in the relay's order
    const threads = new Set<string>()
    for (const e of this.entries.values()) if (e.queued && e.due <= now && e.thread !== undefined) threads.add(e.thread)
    const ids: string[] = []
    for (const [id, e] of this.entries) {
      const early = e.due > now
      if (!e.queued || (early && (e.thread === undefined || !threads.has(e.thread)))) continue
      if (this.o.held(id)) this.entries.delete(id)
      else if (this.o.inflight(id)) {
        if (!early) this.entries.set(id, { ...e, due: now + BASE_MS }) // look again later, not at once in a loop
      } else ids.push(id)
    }
    // the relay answers one request in its own order; more than one request must be cut in that order too
    const place = (id: string) => this.entries.get(id)?.seq ?? Number.POSITIVE_INFINITY
    ids.sort((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b)))
    for (let i = 0; i < ids.length; i += IDS_MAX) {
      const chunk = ids.slice(i, i + IDS_MAX)
      const sent = ctx.transport.sendEphemeral(replayRequestFrame(now, chunk))
      for (const id of chunk) {
        const e = this.entries.get(id)
        if (!e) continue
        // sent: wait for the frame to come back (a new failure queues it again, with a longer pause); link down: try again soon
        if (sent)
          this.entries.set(id, { ...e, n: e.due <= now && !e.nudged ? e.n + 1 : e.n, queued: false, nudged: false })
        else this.entries.set(id, { ...e, due: now + BASE_MS })
      }
    }
    this.arm()
  }
}
