// What the router tells the owner about a thread session that ended after it read a message: the "stopped before it answered" row, a
// scheduled job it never reported on, a card tap it never finished, and the offer to send a turn an Update cut off again. Nothing here
// changes what is routed or claimed.
import { createHash } from 'node:crypto'
import type { WorkersFileT } from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { BRIDGE_COMMIT } from '../version.ts'
import type { WorkerStore } from '../worker/store.ts'
import { unansweredLine } from './quiet-wiring.ts'
import { runEnded } from './reasons.ts'
import {
  type InterruptedList,
  OFFER_MAX_MESSAGES,
  offerable,
  readInterrupted,
  turnEndedSince,
} from './update-resend.ts'

const MAX_NOTICE_FAILURES = 5
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A message id (`m_` + 26 Crockford characters, as the relay requires) that is the same for the same claims. */
export function stableMessageId(what: string, ids: readonly string[]): string {
  const h = createHash('sha256')
    .update(`${what}\n${ids.join('\n')}`)
    .digest()
  let body = ''
  for (let i = 0; i < 26; i++) body += CROCKFORD[(h[i] as number) % (i === 0 ? 8 : 32)]
  return `m_${body}`
}

export class UnansweredReport {
  /** The accepted update marker (read once, then the file is gone), and the reason last logged for a refusal. */
  private interrupted: InterruptedList | null = null
  private markerSaid = ''
  /** Notices being posted now, so a tick does not start the same one twice. */
  private readonly posting = new Set<string>()
  private readonly failures = new Map<string, number>()

  constructor(
    private readonly ctx: BridgeContext,
    private readonly store: WorkerStore,
    private readonly onCardUndelivered: (cardId: string, told?: false | 'unknown') => void,
    /** When the router began (the bridge's clock): the Mac's update marker is accepted only if it was written before. Tests move it. */
    private readonly startedAt: () => number,
  ) {}

  /**
   * A worker that ends between `read_inbound` and its answer. The phone has shown 'seen' and the deadline stood down, so
   * without this the owner gets a read receipt and then silence. One row per thread, whatever the number of messages.
   * Kept in SQL, so a hub restart neither loses nor repeats it. Only called on a fresh workers.json: an unknown supervisor
   * proves nothing about the worker.
   */
  reportUnanswered(file: WorkersFileT, now: number) {
    const { ctx } = this
    const settled: string[] = []
    const report = new Map<string, string[]>()
    const marker = this.markerNow()
    const cut = new Map<string, string[]>()
    const jobs = new Map<string, string[]>()
    const unfinished: string[] = []
    for (const c of this.store.openClaims()) {
      if (c.kind === 'card_action') {
        // An approval the worker read is owed a result: keep the claim open until its run has ended, then end the card as
        // "may have run". Any other tap (or an approval already finished) has nothing left to wait for.
        const card = this.ctx.ledger.get(c.message_id)
        if (card?.state === 'resolved' && card.resolution?.action === 'primary') {
          const e = file.threads[c.thread_id]
          if (!e || !runEnded(e, c.at)) continue
          unfinished.push(c.message_id)
        }
        settled.push(c.message_id)
        continue
      }
      // a wake the session read is done with: it asks for no answer, so a session parking after it is not "unanswered"
      // (so is the answer to its share card, the one `system` notice a thread session gets)
      if (c.kind === 'wake' || c.kind === 'system') {
        settled.push(c.message_id)
        continue
      }
      // cut off, and the owner is asked by a card of its own whether it goes on (session-error-cards.ts `offerGoOn`): no second offer
      const run = file.threads[c.thread_id]
      // the same once a newer message came first: the thread has said that the old work was left
      const told = !!run?.cut_turn || Date.parse(run?.cut_left ?? '') >= c.at
      if ((c.kind === 'text' || c.kind === 'file') && run && told && runEnded(run, c.at)) {
        settled.push(c.message_id)
        continue
      }
      // a turn the Mac's Update now cut off (it named this thread before the swap) is OFFERED again, whether or not the agent had already
      // answered: Talos cannot tell what else it did. Never sent by itself (update-resend.ts). Not for an SDK session: it went on with the
      // turn itself, or asked (above), and a second run would repeat it
      if ((c.kind === 'text' || c.kind === 'file') && marker?.threads.has(c.thread_id) && run?.runtime !== 'sdk') {
        const e = file.threads[c.thread_id]
        if (
          e &&
          runEnded(e, c.at) &&
          c.at <= marker.at &&
          !turnEndedSince(ctx, c.thread_id, c.at) &&
          !turnEndedSince(ctx, c.message_thread, c.at) &&
          offerable(this.store.route(c.message_id)?.notification)
        ) {
          settled.push(c.message_id) // the offer replaces the plain notice; the claim is done either way
          cut.set(c.message_thread, [...(cut.get(c.message_thread) ?? []), c.message_id])
          continue
        }
      }
      if (this.store.answeredIn(c.thread_id, c.message_thread, c.at)) {
        settled.push(c.message_id)
        continue
      }
      const e = file.threads[c.thread_id]
      if (!e || !runEnded(e, c.at)) continue
      if (c.kind === 'schedule_run') {
        jobs.set(c.thread_id, [...(jobs.get(c.thread_id) ?? []), c.message_id])
        continue
      }
      // said where the owner sent it: a sub-thread's message answered by its parent's lead gets the notice in the sub-thread
      report.set(c.message_thread, [...(report.get(c.message_thread) ?? []), c.message_id])
    }
    // end the cards first: a crash between the two leaves the claim open, and the next tick tries again
    for (const id of unfinished) this.onCardUndelivered(id, 'unknown')
    this.store.settleClaims(settled, now)
    for (const [thread, ids] of cut) this.offerAgain(thread, ids, marker as InterruptedList)
    // a scheduled run the session took and never reported on: say so (the run list shows it as it stands), never "send it again"
    for (const [thread, ids] of jobs)
      this.noticeThenSettle(
        'job',
        thread,
        ids,
        now,
        "This thread's session stopped before it finished a scheduled job. Open Schedules to see how the run ended.",
        'unfinished job notice not posted',
      )
    for (const [thread, ids] of report)
      this.noticeThenSettle(
        'unanswered',
        thread,
        ids,
        now,
        unansweredLine(ctx, this.store, thread, ids),
        'unanswered notice not posted',
      )
  }

  /**
   * Post a notice for claims, and settle them once the notice is in the history (the durable local write, which the transport's
   * redelivery then carries): a refused write leaves the claims open, so the next tick (or a restarted router) tries again. The id
   * is derived from the claims and is a valid message id, so a retry replaces the row rather than adding a second one.
   */
  private noticeThenSettle(
    what: string,
    thread: string,
    ids: readonly string[],
    now: number,
    text: string,
    warning: string,
  ) {
    const { ctx } = this
    const id = stableMessageId(what, ids)
    if (this.posting.has(id)) return
    const failed = this.failures.get(id) ?? 0
    if (failed >= MAX_NOTICE_FAILURES) return // a restart tries again; a write that never works is not retried on every poll
    this.posting.add(id)
    const sent = postSystemNotice(ctx, text, { thread: threadRef(ctx, thread), id })
    // postSystemNotice writes the row before its first await, so the row is there (or the write was refused) right now
    if (ctx.store.getMessage(id)) {
      this.failures.delete(id)
      try {
        this.store.settleClaims(ids, now)
      } catch (e) {
        ctx.log.warn(warning, { error: (e as Error).message })
      }
    }
    sent
      .catch((e) => {
        if (!ctx.store.getMessage(id)) this.failures.set(id, failed + 1)
        ctx.log.warn(warning, { error: (e as Error).message })
      })
      .finally(() => this.posting.delete(id))
  }

  /** The update marker once it is accepted (it is deleted by that read); null while none is. A refusal is logged once per reason. */
  private markerNow(): InterruptedList | null {
    if (this.interrupted) return this.interrupted
    const r = readInterrupted(this.ctx.paths.updateInterrupted, {
      now: this.ctx.clock.now(),
      startedAt: this.startedAt(),
      commit: BRIDGE_COMMIT,
    })
    if (r.list) this.interrupted = r.list
    else if (r.why !== 'absent' && r.why !== this.markerSaid) {
      this.markerSaid = r.why
      this.ctx.log.warn('update marker not used', { why: r.why })
    }
    return this.interrupted
  }

  /** One offer for a thread's cut turn (once per thread per update). If it cannot be shown, the plain words are posted: never silent. */
  private offerAgain(thread: string, all: string[], marker: InterruptedList) {
    let ids = all
    const { ctx } = this
    const key = `update_offer:${thread}:${marker.at}`
    if (ctx.store.kvGet(key) !== undefined) return
    ctx.store.kvSet(key, String(ctx.clock.now()))
    const plain = () =>
      postSystemNotice(ctx, "This thread's session stopped before it answered. Send the message again to carry on.", {
        thread: threadRef(ctx, thread),
      }).catch((e) => ctx.log.warn('unanswered notice not posted', { error: (e as Error).message }))
    // the newest few ride on the card; any older ones get the plain words, never silence
    if (ids.length > OFFER_MAX_MESSAGES) {
      void plain()
      ids = ids.slice(-OFFER_MAX_MESSAGES)
    }
    ctx.updateResend
      ?.offer({ thread, name: threadRef(ctx, thread).name, ids })
      .then((ok) => (ok ? undefined : plain()))
      .catch((e) => {
        ctx.log.warn('update resend offer failed', { error: (e as Error).message })
        return plain()
      })
  }
}
