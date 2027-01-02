// A card Talos carried out itself, with nothing left for the agent to do: what the agent is to know of it waits for the owner's next
// message in that thread (`agent_later:<id>`, clock-meta.ts `system_notice`) instead of starting a turn, which costs some of the plan.
import { leadThreadFor } from '@talos-app/protocol'
import type { LedgerRow } from './cards-ledger.ts'
import type { BridgeContext } from './context.ts'
import { cutWorkGoesOn, mainActivity, workerActivity } from './session-activity.ts'

/** A plain yes, and neither Main nor the chat's own session in a turn that could still go on with the answer, or about to go on with one a restart cut. A note or an edit on the card is the owner's words: told at once. */
export function doneCardWaits(ctx: BridgeContext, row: Pick<LedgerRow, 'resolution' | 'thread_id'>): boolean {
  const r = row.resolution
  if (r?.action !== 'primary' || r.edited || r.note?.trim() || mainActivity(ctx).state === 'busy' || cutWorkGoesOn(ctx))
    return false
  const own = leadThreadFor(ctx.config.config, row.thread_id)
  return !own || (workerActivity(ctx, own).state !== 'busy' && !cutWorkGoesOn(ctx, own))
}

/**
 * Hangs `text` on the thread's newest message, for a note with no line of its own there. In front of what hangs there already: how a note
 * begins says whether it may be left out (clock-meta.ts). False when there is no message to hang it on.
 */
export function noteForNextMessage(ctx: Pick<BridgeContext, 'store'>, thread: string, text: string): boolean {
  const last = ctx.store.page({ thread_id: thread, limit: 1 }).messages[0]
  if (!last) return false
  const key = `agent_later:${last.id}`
  const had = ctx.store.kvGet(key)
  if (!had?.includes(text)) ctx.store.kvSet(key, had ? `${text} ${had}` : text)
  return true
}

/** The same for a carried-out card. False: tell the agent now. An owner message that nobody has answered can still be withdrawn, and the note with it. */
export function noteDoneCard(ctx: BridgeContext, row: LedgerRow, thread: string, text: string): boolean {
  try {
    if (!doneCardWaits(ctx, row)) return false
    if (ctx.store.page({ thread_id: thread, limit: 1 }).messages[0]?.author === 'owner') return false
    return noteForNextMessage(ctx, thread, text)
  } catch (e) {
    ctx.log.warn('card result not kept for later', { card: row.id, error: (e as Error).message })
    return false
  }
}
