// The owner's words in a chat, spoken this many minutes ago.
import { fakeClock } from '@talos-app/testkit'
import { noteSpoken } from '../src/always-allow.ts'
import type { BridgeContext } from '../src/context.ts'

export function spokenAgo(ctx: Pick<BridgeContext, 'store'>, minutes: number, thread = 'general') {
  const clock = fakeClock(new Date(Date.now() - minutes * 60_000).toISOString())
  noteSpoken({ store: ctx.store, clock }, thread, 'm_spoken')
}
