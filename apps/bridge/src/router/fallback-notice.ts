import type { ErrorCodeT, WorkerEntryT } from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import type { Notification } from '../notify.ts'
import { FLEET_HANDOVER_WINDOW } from '../peer/ledger.ts'
import { deadlineLine, ownersOwn } from '../worker/busy-line.ts'
import { REASON_TEXT } from './reasons.ts'

export function fleetFallbackLine(n: Notification): string | undefined {
  return n.meta.kind === 'fleet' && n.meta.fleet_type === 'TASK'
    ? `Main cannot answer a fleet job. It waits for the fleet lead to pick it up or for the bridge to send a BLOCK after ${FLEET_HANDOVER_WINDOW}.`
    : undefined
}

export async function postFallbackNotice(
  ctx: BridgeContext,
  n: Notification,
  thread: string,
  reason: ErrorCodeT,
  entry: WorkerEntryT | undefined,
  fleetWait: string | undefined,
) {
  try {
    // the deadline of a live session says what it was doing (busy, waiting for the owner); any other reason keeps its usual row
    const said = entry && ownersOwn(n) ? deadlineLine(threadRef(ctx, thread).name, entry) : null
    await postSystemNotice(
      ctx,
      fleetWait ?? said ?? `Thread session didn't pick this up (${REASON_TEXT[reason] ?? reason}). Main answered.`,
      { thread: threadRef(ctx, thread) },
    )
  } catch (e) {
    ctx.log.warn('fallback notice not posted', { error: (e as Error).message })
  }
}
