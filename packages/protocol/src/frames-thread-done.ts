// Mark done on a thread the agent marked `needs_you` (docs/PROTOCOL.md, "Done with a Needs you").
import { frame } from './frame-base.ts'
import { IsoTs, ThreadId } from './ids.ts'

/**
 * Mark done on a Home row the agent marked `needs_you` (app to relay). `since` is that status's own `since`: the relay ends
 * only the mark the owner was looking at, so one the agent set since then stays. The answer is a `status` frame to every
 * device, the sender included; nothing is answered when the mark is no longer there.
 */
export const ThreadDoneFrame = frame('thread.done', { thread_id: ThreadId, since: IsoTs })
