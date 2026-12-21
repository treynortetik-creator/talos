// A linked TASK (a thread's session passed it to another thread with `to_thread_id`) that came back unanswered goes to the
// thread that sent it, not to Main, which never sent it. Used by the 15 minute expiry and by a target that lost its lead.
import { CLAIM_DEADLINE_COLD_MS, CLAIM_DEADLINE_MS, leadThreadFor, newId, threadSessionMode } from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { systemNotification } from '../notify.ts'
import type { HandoffLedger } from '../worker/handoff.ts'
import { cleanHandoffText, firstWords } from '../worker/handoff.ts'
import type { RouteRow, WorkerStore } from '../worker/store.ts'
import { startRow } from '../worker/working-row.ts'
import type { Decision } from './reach.ts'

/** Why a task came back when its target thread has no lead: a lead that is still there was followed before this is asked. */
export function leadGoneWhy(ctx: BridgeContext, thread: string) {
  return threadSessionMode(ctx.config.config, thread) === 'dedicated'
    ? 'no session answers that thread any more'
    : 'the thread went back to the main session'
}

export interface LinkedReturnDeps {
  ctx: BridgeContext
  store: WorkerStore
  reach(thread: string): Decision
  wake(thread: string): void
  arm(row: RouteRow): void
}

/**
 * A bridge row in the sending thread and one in the target thread, and a note to the session that answers the sending
 * thread (its lead, or Main when it has none). `what` is the quoted task, `why` the reason it came back.
 */
export async function tellSender(d: LinkedReturnDeps, sender: string, target: string, what: string, why: string) {
  const { ctx } = d
  const to = threadRef(ctx, target).name
  const from = threadRef(ctx, sender)
  const text = `The ${to} lead didn't pick up your task (${what}): ${why}.`
  const handoff = { label: `${cleanHandoffText(ctx.config.config.agent.name)} (the bridge)`, type: 'BLOCK' as const }
  const lead = leadThreadFor(ctx.config.config, sender)
  try {
    await postSystemNotice(ctx, `The task from ${from.name} (${what}) was not picked up: ${why}.`, {
      thread: threadRef(ctx, target),
      handoff,
    })
    const r = lead ? d.reach(lead) : undefined
    // no lead, or one that cannot take it now (its own session is down): main hears it, as for any task nobody took
    if (!lead || r?.to !== 'worker') return await postSystemNotice(ctx, text, { thread: from, toAgent: true, handoff })
    const id = newId('m')
    const ts = new Date(ctx.clock.now()).toISOString()
    const now = ctx.clock.now()
    const cold = r.cold
    const row: RouteRow = {
      message_id: id,
      thread_id: lead,
      notification: systemNotification({ thread: from, text, ts, id }),
      woke_at: now,
      deadline_at: now + (cold ? CLAIM_DEADLINE_COLD_MS : CLAIM_DEADLINE_MS),
      cold,
    }
    // The route (and so the deadline) goes in BEFORE the note is stored and sent: a crash or a slow send can never leave a note
    // with no deadline, and the lead can read it the moment the row shows (read_inbound needs the route).
    const fresh = d.store.addRoute(row)
    if (fresh) d.arm(row) // a lead that never takes it falls back to main at the deadline, as for any routed message
    await postSystemNotice(ctx, text, { thread: from, id, handoff })
    d.wake(lead)
    if (cold && fresh) startRow(ctx, lead, now)
  } catch (e) {
    ctx.log.warn('linked task notice not posted', { sender, target, error: (e as Error).message })
  }
}

/** An unclaimed hand-off that came back: when it is a linked task, tell the thread that sent it (true), else leave it to the caller. */
export function returnLinked(d: LinkedReturnDeps, handoffs: HandoffLedger, row: RouteRow, why: string): boolean {
  const sender = row.notification.meta.handoff_from === 'thread' ? handoffs.sourceOf(row.message_id) : undefined
  if (!sender) return false
  const what = `"${firstWords(row.notification.content.split('\n\n').slice(1).join(' '), 12)}"`
  void tellSender(d, sender, row.thread_id, what, why)
  return true
}
