// "Warm this thread": the owner began to type into a sleeping SDK thread, so the Mac starts its session before the message is there.
// Signed by the owner's device, sent only while connected, never stored, acked or answered. Nothing goes to Claude.
import { ownerFrame } from './frame-base.ts'
import { ThreadId } from './ids.ts'

/**
 * In `ready.features`: this relay passes `thread.warm`. Whether the connected Mac takes it is `WorkersStatus.warm` (the bridge's
 * hello list is full). An app sends the frame only with both.
 */
export const THREAD_WARM_FEATURE = 'thread-warm/1'

export const ThreadWarmFrame = ownerFrame('thread.warm', { thread_id: ThreadId })
