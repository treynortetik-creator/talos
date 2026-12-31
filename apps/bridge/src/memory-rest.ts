// Before an update on a Mac short of memory (#2115), the app asks the bridge what may rest: the bridge knows which threads still have
// something open for the owner, and it can reach the threads that run without a terminal.
import { leadThreadFor } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import { cardWaiting } from './router/turn-push.ts'
import { configSdkIds, writeRest } from './worker/files.ts'
import { WorkerStore } from './worker/store.ts'
import { holdsOpen } from './worker/waiting.ts'

const threadIds = (ctx: BridgeContext): string[] => ctx.config.config.threads.map((t) => t.id)

/** Does any card, permission or question wait for the owner's answer, in any thread? */
export function ownerIsAsked(ctx: BridgeContext): boolean {
  const now = ctx.clock.now()
  return threadIds(ctx).some((id) => cardWaiting(ctx, id, 0, now))
}

/** The same for one session's conversation (null: Main's): the threads it answers, and the cards it raised in any other. */
export function sessionAsks(ctx: BridgeContext, lead: string | null): boolean {
  const now = ctx.clock.now()
  const own = (id: string) => (leadThreadFor(ctx.config.config, id) ?? null) === lead
  if (threadIds(ctx).some((id) => own(id) && cardWaiting(ctx, id, 0, now))) return true
  const cards = lead === null ? [] : ctx.ledger.list('pending').filter((c) => Date.parse(c.expires_at) > now)
  if (!cards.length) return false
  const store = new WorkerStore(ctx.store.db)
  return cards.some((c) => store.cardRaiser(c.id) === lead)
}

/** Asks every thread without a terminal to park if it is at rest (sdk-thread/runner.ts `rest`). Returns the threads that wait: none of them is asked. */
export function restThreads(ctx: BridgeContext): string[] {
  const { home } = ctx.paths
  const now = ctx.clock.now()
  const waiting = threadIds(ctx).filter((id) => cardWaiting(ctx, id, 0, now) || holdsOpen(home, id))
  for (const id of configSdkIds(home)) if (!waiting.includes(id)) writeRest(home, id, now)
  return waiting
}
