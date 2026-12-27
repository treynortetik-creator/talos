// What a thread's status says about messages parked for the owner (no automatic hand-over to Main).
import { z } from 'zod'
import { IsoTs } from './ids.ts'

/** The line in a thread for a message its session did not take: how it starts, and what follows the thread's name. */
export const QUEUED_START = "Your message hasn't reached "
export const QUEUED_AFTER_NAME = ' yet. It stays queued ('

/** The longest `waiting.ids_hash` (and a `main_take`'s `ids_hash`): a short digest of the parked message ids, enough to tell one list from another. */
export const WAITING_HASH_MAX = 64
/**
 * Messages parked for this thread because its session did not take them (never given to Main by themselves): how many, a hash of the
 * list (the app sends it back with `main_take`, and the bridge refuses a list that has changed), and when the oldest began waiting.
 * Present only while at least one is parked.
 */
export const StatusWaiting = z.object({
  count: z.number().int().min(1).max(10_000),
  ids_hash: z.string().min(1).max(WAITING_HASH_MAX),
  oldest_at: IsoTs,
})
export type StatusWaitingT = z.infer<typeof StatusWaiting>
