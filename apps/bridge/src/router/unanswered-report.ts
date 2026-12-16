// What the router tells the owner about a thread session that ended after it read a message (a pure move out of router.ts, which has a
// size limit): the "stopped before it answered" row, a scheduled job it never reported on, a card tap it never finished, and the offer to send
// a turn an Update cut off again. Nothing here changes what is routed or claimed.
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

export class UnansweredReport {
  /** The accepted update marker (read once, then the file is gone), and the reason last logged for a refusal. */
  private interrupted: InterruptedList | null = null
  private markerSaid = ''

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
      if (c.kind === 'wake') {
        settled.push(c.message_id)
        continue
      }
      // a turn the Mac's Update now cut off (it named this thread before the swap) is OFFERED again, whether or not the agent had already
      // answered: Talos cannot tell what else it did. Never sent by itself (update-resend.ts).
      if ((c.kind === 'text' || c.kind === 'file') && marker?.threads.has(c.thread_id)) {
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
    for (const [thread, ids] of jobs) {
      this.store.settleClaims(ids, now)
      postSystemNotice(
        ctx,
        "This thread's session stopped before it finished a scheduled job. Open Schedules to see how the run ended.",
        { thread: threadRef(ctx, thread) },
      ).catch((e) => ctx.log.warn('unfinished job notice not posted', { error: (e as Error).message }))
    }
    for (const [thread, ids] of report) {
      this.store.settleClaims(ids, now)
      postSystemNotice(ctx, unansweredLine(ctx, this.store, thread, ids), { thread: threadRef(ctx, thread) }).catch(
        (e) => ctx.log.warn('unanswered notice not posted', { error: (e as Error).message }),
      )
    }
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
