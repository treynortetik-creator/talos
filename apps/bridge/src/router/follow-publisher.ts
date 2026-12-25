// What each thread is doing, for the iPhone Lock Screen box (#1713; protocol follow.ts). Read from what the bridge already knows (the
// `workers.status` picture it builds every tick, and the cards waiting on the owner), and sent to the relay as `follow.state`:
// thread ids and one of four state words, never a name, a message, a question, a command, a file or an error text.
//
//   - Coalesced: a change is sent at once unless one went out in the last COALESCE_MS; then it waits for a later tick, so a burst of
//     changes is one frame carrying the last of them.
//   - Heartbeat: while any thread is in play the same picture is sent again every FOLLOW_BEAT_MS, so the relay can tell "the Mac is
//     there and nothing changed" from "the Mac is gone". When the last row ends, one empty frame says so.
//   - Retried: a frame the transport refused (no connection) is tried again after 2, 5, 15 and then every 60 seconds, always with the
//     picture as it is by then. After a reconnect (`reset`) the picture goes again whatever was sent before.
//   - Only to a relay that lists FOLLOW_FEATURE; an older relay is never sent the frame.
//   - Working that ends: done if the session is still there, stopped if it failed or was stopped. Done and Stopped stay FOLLOW_DONE_MS.
//   - A Mac whose supervisor is not reporting says nothing about "working": those rows are left out rather than guessed.
import {
  FOLLOW_BEAT_MS,
  FOLLOW_DONE_MS,
  FOLLOW_FEATURE,
  FOLLOW_SEND_MAX,
  type FollowRowT,
  type FollowStateT,
  rankFollowRows,
  type WorkersStatusT,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { type CardSources, cardWaiting } from './turn-push.ts'

export const FOLLOW_COALESCE_MS = 2_000
const RETRY_MS = [2_000, 5_000, 15_000, 60_000] as const
/** After one of these a thread that was working has stopped, rather than finished its turn. */
const STOPPED_STATES: readonly string[] = ['failed', 'off', 'stopping', 'parking', 'parked']

export type FollowInput = {
  status: WorkersStatusT
  /** Every configured thread id. */
  threads: readonly string[]
  /** Main's own prompt at the Mac is shown on this thread. */
  mainThread: string
  /** A card (or a permission or question) waits on the owner in this thread. */
  cardWaits: (thread: string) => boolean
  now: number
}

type Seen = { state: FollowStateT; since: number }

export class FollowPublisher {
  private on = false
  private seen = new Map<string, Seen>()
  private sentKey: string | null = '[]'
  private lastSentAt = 0
  private n = 0
  private failures = 0
  private retryAt = 0

  /** `send` returns false when the frame did not leave (the transport is not connected). */
  constructor(private readonly send: (n: number, rows: FollowRowT[]) => boolean) {}

  setRelayFeatures(features: readonly string[]): void {
    this.on = features.includes(FOLLOW_FEATURE)
    if (!this.on) this.reset()
  }

  /** After a reconnect: the next tick sends the picture again, empty or not. */
  reset(): void {
    this.sentKey = null
    this.failures = 0
    this.retryAt = 0
  }

  tick(inp: FollowInput): void {
    if (!this.on) return
    const rows = this.rows(inp)
    const key = JSON.stringify(rows.map((r) => [r.thread_id, r.state]))
    const { now } = inp
    if (now < this.retryAt) return
    if (key !== this.sentKey) {
      if (this.sentKey !== null && this.lastSentAt > 0 && now - this.lastSentAt < FOLLOW_COALESCE_MS) return
    } else if (rows.length === 0 || now - this.lastSentAt < FOLLOW_BEAT_MS) {
      return
    }
    this.emit(rows, key, now)
  }

  private emit(rows: FollowRowT[], key: string, now: number): void {
    let ok = false
    try {
      ok = this.send(++this.n, rows)
    } catch {
      ok = false
    }
    if (ok) {
      this.sentKey = key
      this.lastSentAt = now
      this.failures = 0
      return
    }
    this.retryAt = now + (RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)] ?? 60_000)
    this.failures++
  }

  private rows(inp: FollowInput): FollowRowT[] {
    const { status, now } = inp
    const online = status.supervisor_online
    const out: Array<{ thread_id: string; state: FollowStateT; since: string }> = []
    const keep = new Set<string>()
    for (const t of inp.threads) {
      const item = status.threads.find((i) => i.thread_id === t)
      const waits =
        Boolean(item?.needs_you) ||
        Boolean(item?.waiting) ||
        (t === inp.mainThread && Boolean(status.main_needs_you)) ||
        inp.cardWaits(t)
      const working = online && item !== undefined && item.state === 'busy'
      const prev = this.seen.get(t)
      const current: FollowStateT | null = waits ? 'waits' : working ? 'working' : null
      if (current) {
        if (prev?.state !== current) this.seen.set(t, { state: current, since: now })
      } else if (prev?.state === 'working' && online) {
        const stopped = item === undefined || STOPPED_STATES.includes(item.state)
        this.seen.set(t, { state: stopped ? 'stopped' : 'done', since: now })
      } else if (prev?.state === 'waits') {
        this.seen.delete(t) // the owner dealt with it
      } else if (prev && (prev.state === 'done' || prev.state === 'stopped') && now - prev.since >= FOLLOW_DONE_MS) {
        this.seen.delete(t)
      }
      const s = this.seen.get(t)
      // a thread with no news about its work is left out, not guessed at
      if (!s || (!online && s.state === 'working')) continue
      keep.add(t)
      out.push({ thread_id: t, state: s.state, since: new Date(s.since).toISOString() })
    }
    for (const t of [...this.seen.keys()]) if (!keep.has(t) && !inp.threads.includes(t)) this.seen.delete(t)
    return rankFollowRows(out).slice(0, FOLLOW_SEND_MAX)
  }
}

/** One look from the router's tick: reads the config and the cards waiting, and hands the picture to the publisher. Never throws. */
export function tickFollow(follow: FollowPublisher, ctx: BridgeContext, status: WorkersStatusT): void {
  try {
    const cfg = ctx.config.config
    const now = ctx.clock.now()
    let pending: ReturnType<CardSources['ledger']['list']> | undefined // read once for all threads, and only when one asks
    const ledger = { list: () => (pending ??= ctx.ledger.list('pending')) }
    const cards: CardSources = { ledger, permission: ctx.permission, questions: ctx.questions }
    follow.tick({
      status,
      threads: cfg.threads.map((t) => t.id),
      mainThread: cfg.default_thread,
      cardWaits: (t) => cardWaiting(cards, t, 0, now),
      now,
    })
  } catch (e) {
    ctx.log.warn('lock screen state not sent', { error: (e as Error).message })
  }
}
