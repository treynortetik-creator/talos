// Asking the relay again, by id, for a consumable frame whose hand-over failed (docs: issue #1910).
// The relay already holds such a frame as `delivered` and re-sends it only on the next hello, which on a steady link can be days
// away. So after a pause the bridge sends a `replay.request`. It never gives up: the pause doubles from 30 s to 10 min and stays
// there until the frame is handed over (Inbound.done) or is found already seen (the relay then gets `consumed`). One timer serves
// every failed id, and the ids go out up to 200 to a request, so hundreds of failures cost a few frames, not hundreds of timers.
import type { BridgeContext } from './context.ts'
import { replayRequestFrame } from './frames-out.ts'
import type { Item } from './inbound-shared.ts'

const BASE_MS = 30_000
const CAP_MS = 10 * 60_000
/** Most failed ids remembered; past it the oldest waits for the next hello like any frame the relay still holds. */
const KEEP = 500
/** The relay takes at most this many ids in one replay.request. */
const IDS_MAX = 200

type Entry = { n: number; due: number; queued: boolean }

export class ReAsk {
  private readonly entries = new Map<string, Entry>()
  private timer: unknown
  private timerAt = 0

  constructor(
    private readonly o: {
      ctx: () => Pick<BridgeContext, 'clock' | 'closing' | 'store' | 'transport'>
      consumable: (type: string) => boolean
      /** A frame the peer-list hold (inbound-peer.ts retryHeld) already asks for: one asker per frame. */
      held: (id: string) => boolean
      /** A frame being handled right now: not asked for, looked at again 30 s later. */
      inflight: (id: string) => boolean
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
      const n = this.entries.get(id)?.n ?? 0
      this.entries.delete(id) // re-inserted last: the oldest entry is the first to go when the map is full
      this.entries.set(id, { n, due: now + Math.min(BASE_MS * 2 ** n, CAP_MS), queued: true })
    }
    while (this.entries.size > KEEP) this.entries.delete(this.entries.keys().next().value as string)
    this.arm()
  }

  /** The id is settled (handed over, answered as seen, or now asked for by the peer-list hold): nothing more to ask for here. */
  settle(id: string): void {
    this.entries.delete(id)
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
    const ids: string[] = []
    for (const [id, e] of this.entries) {
      if (!e.queued || e.due > now) continue
      if (this.o.held(id)) this.entries.delete(id)
      else if (this.o.inflight(id))
        this.entries.set(id, { ...e, due: now + BASE_MS }) // look again later, not at once in a loop
      else ids.push(id)
    }
    for (let i = 0; i < ids.length; i += IDS_MAX) {
      const chunk = ids.slice(i, i + IDS_MAX)
      const sent = ctx.transport.sendEphemeral(replayRequestFrame(now, chunk))
      for (const id of chunk) {
        const e = this.entries.get(id)
        if (!e) continue
        // sent: wait for the frame to come back (a new failure queues it again, with a longer pause); link down: try again soon
        if (sent) this.entries.set(id, { n: e.n + 1, due: e.due, queued: false })
        else this.entries.set(id, { ...e, due: now + BASE_MS })
      }
    }
    this.arm()
  }
}
