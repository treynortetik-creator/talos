// Main's claim of a message that has a route row, and what happens when the database refuses to write it (router.claimLate).
import type { BridgeContext } from '../context.ts'
import type { RouteRow, WorkerStore } from '../worker/store.ts'

/** A hand-over to main whose claim and row the database refused to write is tried again after this long. */
export const CLAIM_RETRY_MS = 5_000

/**
 * Takes the claim together with its hand-over row (`claim(true)`: both are written or neither is). When the database refuses, the
 * route stays unclaimed (a later start finds it) and `retry` arms it again. Only a take the owner asked for goes on without the row
 * (`claim(false)`): its stamped offer is the record a start finishes it from (thread-offers.ts `finishLostTakes`).
 */
export function claimWithRow(
  r: { ctx: BridgeContext; store: WorkerStore },
  messageId: string,
  claim: (withRow: boolean) => boolean,
  retry: (row: RouteRow) => void,
): boolean {
  try {
    return claim(true)
  } catch (e) {
    r.ctx.log.warn('main hand-over not recorded', { error: (e as Error).message })
    if (r.store.offer(messageId)?.taken_at != null) return claim(false)
    const row = r.store.route(messageId)
    if (row) retry(row)
    return false
  }
}
