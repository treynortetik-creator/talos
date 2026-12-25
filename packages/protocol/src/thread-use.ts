// When each thread was last used, and which ones the owner put to sleep (docs/THREADS.md "Quiet threads"). The relay keeps both, so
// that every device folds away the same threads.
import { z } from 'zod'
import { frame } from './frame-base.ts'
import { IsoTs, ThreadId } from './ids.ts'

/** An app that lists it in its hello is sent `thread.sleep`; an older page never is, and has the mark from its next `ready`. */
export const THREAD_SLEEP_FEATURE = 'thread-sleep/1'

const Seq = z.number().int().nonnegative()

/** In an app's `ready`. A relay that sends it takes `thread.sleep`. */
export const ThreadUse = z.object({
  /** The relay has known every use since then: a thread `used` does not name was last used before it. */
  since: IsoTs,
  used: z.record(z.string().max(80), IsoTs),
  /** Per thread put to sleep: the relay's newest event number then. Anything newer in the thread wakes it. */
  asleep: z.record(z.string().max(80), Seq),
})
export type ThreadUseT = z.infer<typeof ThreadUse>

/**
 * "Let it sleep" and "Wake it up" on a thread, and on its side chats with it. The app sends the ids and which of the two; the relay
 * answers EVERY device, the sender included, with the same frame and `seq` (its newest event number) or `at` (when it was woken).
 */
export const ThreadSleepFrame = frame('thread.sleep', {
  thread_ids: z.array(ThreadId).min(1).max(100),
  asleep: z.boolean(),
  seq: Seq.optional().catch(undefined),
  at: IsoTs.optional().catch(undefined),
})
