import type { ErrorCodeT } from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import type { Notification } from '../notify.ts'
import { FLEET_HANDOVER_WINDOW } from '../peer/ledger.ts'
import { REASON_TEXT } from './reasons.ts'
import { TAKEN_NOTICE } from './thread-offer-words.ts'

export function fleetFallbackLine(n: Notification): string | undefined {
  return n.meta.kind === 'fleet' && n.meta.fleet_type === 'TASK'
    ? `Main cannot answer a fleet job. It waits for the fleet lead to pick it up or for the bridge to send a BLOCK after ${FLEET_HANDOVER_WINDOW}.`
    : undefined
}

/** 'notice' / 'quiet', or a decision taken when the notice is about to be posted. */
export type Asked = 'notice' | 'quiet' | (() => 'notice' | 'quiet')

/**
 * The system row after Main is given a message the thread's session did not take. `asked`: the owner chose it on the card, so the row says
 * so ('notice'), or says nothing because another message of the same tap already did ('quiet'). Without it (a schedule run or a fleet job,
 * which still go to Main at their deadline), the row names the reason.
 */
export async function postFallbackNotice(
  ctx: BridgeContext,
  thread: string,
  reason: ErrorCodeT,
  fleetWait: string | undefined,
  askedOrLater?: Asked,
) {
  // a repeat decides now, after Main has the message: one that failed before it got here has not used the take's line up
  const asked = typeof askedOrLater === 'function' ? askedOrLater() : askedOrLater
  if (asked === 'quiet') return
  try {
    await postSystemNotice(
      ctx,
      asked === 'notice'
        ? TAKEN_NOTICE
        : (fleetWait ?? `Thread session didn't pick this up (${REASON_TEXT[reason] ?? reason}). Main answered.`),
      { thread: threadRef(ctx, thread) },
    )
  } catch (e) {
    ctx.log.warn('fallback notice not posted', { error: (e as Error).message })
  }
}
