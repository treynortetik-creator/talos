// Before an update on a Mac short of memory (#2115), the app asks the bridge what may rest: the bridge knows which threads still have
// something open for the owner, and it can reach the threads that run without a terminal.
import type { BridgeContext } from './context.ts'
import { cardWaiting } from './router/turn-push.ts'
import { configSdkIds, writeRest } from './worker/files.ts'
import { holdsOpen } from './worker/waiting.ts'

const threadIds = (ctx: BridgeContext): string[] => ctx.config.config.threads.map((t) => t.id)

/** Does any card, permission or question wait for the owner's answer, in any thread? */
export function ownerIsAsked(ctx: BridgeContext): boolean {
  const now = ctx.clock.now()
  return threadIds(ctx).some((id) => cardWaiting(ctx, id, 0, now))
}

/** Asks every thread without a terminal to park if it is at rest (sdk-thread/runner.ts `rest`). Returns the threads that wait: none of them is asked. */
export function restThreads(ctx: BridgeContext): string[] {
  const { home } = ctx.paths
  const now = ctx.clock.now()
  const waiting = threadIds(ctx).filter((id) => cardWaiting(ctx, id, 0, now) || holdsOpen(home, id))
  for (const id of configSdkIds(home)) if (!waiting.includes(id)) writeRest(home, id, now)
  return waiting
}
