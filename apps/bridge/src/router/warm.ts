// `thread.warm`: the owner began to type into a thread. An SDK thread of its own gets a note for the supervisor to start its
// session (sdk-thread/warm.ts decides whether it does). Not with the plan brake on. Nothing is answered or said.
import { threadSessionMode } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { effectiveRuntime } from '../sdk-thread/default-runtime.ts'
import { writeWarm } from '../worker/files.ts'
import { governorNow } from './governor.ts'

export function warmThread(ctx: BridgeContext, threadId: string): void {
  const cfg = ctx.config.config
  const t = cfg.threads.find((x) => x.id === threadId)
  if (!t || t.archived || threadSessionMode(cfg, t.id) !== 'dedicated') return
  if (effectiveRuntime(cfg, t, ctx.config.sdkDefault) !== 'sdk') return
  const brake = governorNow(ctx).state
  if (brake === 'paused' || brake === 'park_all') return
  writeWarm(ctx.paths.home, threadId, ctx.clock.now())
}
