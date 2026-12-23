// A hand-over to Main that failed for a reason of its own (never a stop). An owner's message is never given up: it is tried again by itself,
// each wait longer than the last, for as long as Main has not got it, and the owner is told once. How often it failed and that the owner was
// told are on the `main_handover` row; the waits are in memory, because a start tries every row that is left at once (router.resume).
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import type { Notification } from '../notify.ts'
import type { RouteRow, WorkerStore } from '../worker/store.ts'

/** The wait after the 1st, 2nd, ... failure; the last one repeats. */
const WAITS_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000]
/** The owner is told at this failure (a take tells at its first: thread-offers.ts), and a repeat of anything else is given up. */
const TELL_AFTER = 3

const KEEPS_TRYING =
  'A message could not be handed to the main session yet. Talos keeps trying by itself, so you do not need to send it again.'
const GIVEN_UP = 'A message could not be handed to the main session. Send it again to carry on.'

/** Not the owner's words: a run or a fleet job has its own time window and its own report, and must not reach Main long after it. */
const NOT_OWNERS = new Set(['schedule_run', 'fleet', 'wake', 'card_action', 'handoff'])
const isOwnerMessage = (n: Notification) => !NOT_OWNERS.has(n.meta.kind ?? '')

type Failed = Pick<RouteRow, 'message_id' | 'thread_id' | 'notification'>

/**
 * Posts the one line about these failed hand-overs and marks their rows as told the moment it is queued. Rejects, with the mark taken
 * back, when the line was not sent and is not in the outbox. `onTold` hears each change (a row that was never written cannot hold the mark).
 */
export async function sayOnce(
  ctx: BridgeContext,
  store: WorkerStore,
  ids: readonly string[],
  text: string,
  thread: string,
  onTold: (told: boolean) => void = () => {},
): Promise<void> {
  let marked = false
  const mark = (told: boolean) => {
    marked = told
    onTold(told)
    try {
      store.markHandoverTold(ids, told ? ctx.clock.now() : null)
    } catch (e) {
      ctx.log.warn('main hand-over not marked as told', { error: (e as Error).message })
    }
  }
  try {
    await postSystemNotice(ctx, text, {
      thread: threadRef(ctx, thread),
      throwIfUnsent: true,
      onQueued: () => mark(true),
    })
    if (!marked) mark(true) // sent without an outbox row
  } catch (e) {
    mark(false)
    throw e
  }
}

export class HandoverRetry {
  private readonly timers = new Map<string, unknown>()
  private readonly telling = new Set<string>()
  private closed = false

  constructor(
    private readonly ctx: BridgeContext,
    private readonly store: WorkerStore,
    private readonly shownIn: (n: Notification, lead: string) => string,
    /** Hands the message to Main again (router.redeliver). */
    private readonly again: (row: RouteRow) => void,
  ) {}

  /** Main did not get this message. `repeat`: it was not the first try. */
  failed(row: Failed, e: Error, repeat: boolean): void {
    const { ctx, store } = this
    const id = row.message_id
    const owners = isOwnerMessage(row.notification)
    if (!owners && !repeat) return // left for the next start
    let failures = TELL_AFTER
    try {
      // no row: Main has it, or the row was never written and the thread offers write it first (thread-offers.ts retryTakes)
      if (!store.hasMainHandover(id)) return
      failures = store.failMainHandover(id)
    } catch (err) {
      ctx.log.warn('main hand-over failure not counted', { error: (err as Error).message })
    }
    if (repeat) ctx.log.error('main redelivery failed', { error: e.message, attempts: failures })
    if (owners) {
      this.arm(id, failures)
      if (failures >= TELL_AFTER) this.tellOnce(row)
      return
    }
    if (failures < TELL_AFTER) return
    try {
      store.endMainHandover(id, ctx.clock.now())
    } catch (err) {
      ctx.log.warn('main hand-over not cleared', { error: (err as Error).message })
    }
    const thread = threadRef(ctx, this.shownIn(row.notification, row.thread_id))
    postSystemNotice(ctx, GIVEN_UP, { thread }).catch((err) =>
      ctx.log.warn('hand-over notice not posted', { error: (err as Error).message }),
    )
  }

  /**
   * Main holds the claim and has not got the message: its hand-over runs, or failed and is tried again. (An offer row that stands with
   * main's claim is a hand-over whose own row could not be written.) A store that cannot say reads as true: the owner is not asked to resend.
   */
  undelivered(id: string): boolean {
    try {
      if (this.store.claimedBy(id) !== 'main') return false
      return this.store.hasMainHandover(id) || this.store.offer(id) !== undefined
    } catch (e) {
      this.ctx.log.warn('main hand-over not read', { error: (e as Error).message })
      return true
    }
  }

  /** A try begins now (a start, or the thread offers): the one that waited is not needed. */
  begin(id: string): void {
    const t = this.timers.get(id)
    if (t !== undefined) this.ctx.clock.clearTimeout(t)
    this.timers.delete(id)
  }

  close(): void {
    this.closed = true
    for (const id of [...this.timers.keys()]) this.begin(id)
  }

  private arm(id: string, failures: number): void {
    if (this.closed) return
    this.begin(id)
    const wait = WAITS_MS[Math.min(Math.max(failures, 1), WAITS_MS.length) - 1]
    this.timers.set(
      id,
      this.ctx.clock.setTimeout(() => this.due(id, failures), wait),
    )
  }

  private due(id: string, failures: number): void {
    const { ctx, store } = this
    this.timers.delete(id)
    if (this.closed || ctx.closing) return
    // another bridge owns the Mac's connection now and has the same rows: not both at once
    try {
      if (ctx.superseded) throw new Error('another bridge owns the connection')
      const row = store.route(id)
      // its thread was deleted, or another process handed it over
      if (!row || store.claimedBy(id) !== 'main' || !store.hasMainHandover(id)) return
      this.again(row)
    } catch (e) {
      ctx.log.warn('main hand-over not tried again yet', { error: (e as Error).message })
      this.arm(id, failures)
    }
  }

  /** Marked as told when the line is queued, not when the relay has answered (a stop between must not tell twice). One refused is told later. */
  private tellOnce(row: Failed): void {
    const { ctx, store } = this
    const id = row.message_id
    if (this.telling.has(id)) return
    this.telling.add(id)
    void (async () => {
      if (store.handoverTold(id)) return
      await sayOnce(ctx, store, [id], KEEPS_TRYING, this.shownIn(row.notification, row.thread_id))
    })()
      .catch((e) => ctx.log.warn('hand-over notice not posted', { error: (e as Error).message }))
      .finally(() => this.telling.delete(id))
  }
}
