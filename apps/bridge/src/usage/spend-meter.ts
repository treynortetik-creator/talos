// When to ask Claude Code for the company spend figure, and what to keep of the answer (spend-runner.ts runs the process; the
// protocol's `spendReadingFromUsage` reads the answer). Never a pane, never a typed `/usage`, never Talos calling an API.
//
// Schedule: the first run after a jittered 30 to 90 seconds, then every 30 minutes after the last run finished, and when a phone
// asks for a thread's history (`onOpen`, with the last good reading over 5 minutes old: a real foreground signal does not exist yet, so
// in practice the 30-minute tick does the work). One run in flight at most. A failed run backs off to the next 30-minute slot and an
// app open does not break the back-off. A seat with no company limit to show (a personal plan, no login, no extra-usage block) is
// left alone for 6 hours, opens included; the next run notices a changed plan or a new login. Nothing runs while the relay is
// disconnected (no app can see the figure); the first tick after it is back counts as an open. The poll (the hub's, every 10 s) calls
// `tick`; there is no timer of its own.
//
// A plain failure (a bad exit, a timeout, no claude) keeps the last good reading, which carries its true time. An answer that was
// understood but gives no reading (a personal plan, extra usage off, another currency) clears it: the plan changed.
// A failure logs one info line per distinct reason, a fixed code only: never an amount, a name or an id.
import { type RateLimitT, spendReadingFromUsage } from '@talos-app/protocol'
import type { Logger } from '../log.ts'
import type { UsageRun } from './spend-runner.ts'

export const SPEND_START_MIN_MS = 30_000
export const SPEND_START_SPAN_MS = 60_000
export const SPEND_EVERY_MS = 30 * 60_000
export const SPEND_OPEN_STALE_MS = 5 * 60_000
/** The wait after an answer that says this seat has no company limit to show. */
export const SPEND_QUIET_MS = 6 * 60 * 60_000
const QUIET_REASONS: ReadonlySet<string> = new Set(['plan', 'no extra usage'])

export type SpendMeterOptions = {
  /** One question to Claude Code (spend-runner.ts). */
  run: () => Promise<UsageRun>
  now?: () => number
  random?: () => number
  /** The time the bridge started; the first run is due a jittered half minute to a minute and a half after it. */
  startedAt?: number
  /** Whether the relay is connected: with no app able to see the figure, nothing runs. Default: always. */
  connected?: () => boolean
  log?: Pick<Logger, 'info'>
  /** Called when a run ends, so the pool's next poll sends the new reading (tests leave it out). */
  close?: () => void
}

export class SpendMeter {
  private readonly now: () => number
  private dueAt: number
  private inflight: Promise<void> | undefined
  private good: RateLimitT | undefined
  private lastGoodAt: number | undefined
  private lastFailed = false
  private lastReason: string | undefined
  private closed = false
  private up: boolean | undefined
  private quietUntil = 0

  constructor(private readonly o: SpendMeterOptions) {
    this.now = o.now ?? Date.now
    this.dueAt =
      (o.startedAt ?? this.now()) + SPEND_START_MIN_MS + Math.floor((o.random ?? Math.random)() * SPEND_START_SPAN_MS)
  }

  /** The poll: starts a run when one is due and none is in flight. */
  tick(nowMs: number): void {
    const up = this.o.connected?.() ?? true
    const reconnected = up && this.up === false
    this.up = up
    if (this.closed || !up) return
    if (reconnected) this.onOpen(nowMs)
    if (!this.inflight && nowMs >= this.dueAt) this.start()
  }

  /** A phone opened the app: ask again when the reading is stale (or nothing was asked yet), unless a failure is backing off. */
  onOpen(nowMs: number): void {
    if (this.closed || this.inflight || nowMs < this.quietUntil || !(this.o.connected?.() ?? true)) return
    const stale = this.lastGoodAt === undefined ? !this.ran : nowMs - this.lastGoodAt > SPEND_OPEN_STALE_MS
    if (stale && !(this.lastFailed && nowMs < this.dueAt)) this.start()
  }

  /** The `spend_limit` row, or undefined when there is none. A reading belongs to its calendar month (the Mac's zone). */
  reading(): RateLimitT | undefined {
    const g = this.good
    if (!g?.as_of) return g
    const then = new Date(g.as_of)
    const now = new Date(this.now())
    return then.getFullYear() === now.getFullYear() && then.getMonth() === now.getMonth() ? g : undefined
  }

  /** Resolves when the run in flight (if any) has been taken in: for tests. */
  async settled(): Promise<void> {
    await this.inflight
  }

  close(): void {
    this.closed = true
    this.o.close?.()
  }

  private ran = false

  private start(): void {
    this.ran = true
    this.inflight = this.o
      .run()
      .catch((): UsageRun => ({ ok: false, reason: 'could not run' }))
      .then((r) => this.take(r))
      .finally(() => {
        this.inflight = undefined
      })
  }

  private take(r: UsageRun): void {
    if (this.closed) return
    const at = this.now()
    this.dueAt = at + SPEND_EVERY_MS
    this.quietUntil = 0
    let reason: string | undefined
    if (r.ok) {
      const p = spendReadingFromUsage(r.answer, new Date(at).toISOString())
      if (p.ok) {
        this.good = p.reading
        this.lastGoodAt = at
        this.lastFailed = false
        this.lastReason = undefined
        return
      }
      this.good = undefined // understood, and it says there is no company limit for this seat now
      this.lastGoodAt = at
      this.lastFailed = false
      reason = p.reason
      if (QUIET_REASONS.has(reason)) this.dueAt = this.quietUntil = at + SPEND_QUIET_MS
    } else {
      this.lastFailed = true
      reason = r.reason
    }
    if (reason !== this.lastReason) this.o.log?.info('spend meter: no reading', { reason })
    this.lastReason = reason
  }
}
