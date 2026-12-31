// Option C's per-poll tick on the live bridge (docs/OPTION-C.md): what the app is told about thread sessions, Main's state and its
// usage readings. The Bridge owns the relay feature list and the last usage reading sent; this reads them and reports the new reading.
import type { BridgeContext } from '../context.ts'
import * as frames from '../frames-out.ts'
import { sdkMainState, withSdkMainTurn } from '../main-wake.ts'
import { raiseMcpSignInCards } from '../mcp-signin-cards.ts'
import { removalsOf } from '../owed-removals.ts'
import type { ThreadRouter } from '../router/router.ts'
import { stepJobsOf } from '../step-jobs/service.ts'
import { mcpServersTick } from './main-mcp-servers-tick.ts'

/** What one tick reads of the bridge: `usageSentKey` is the last usage reading sent, and `rememberUsageKey` stores a new one. */
export type OptionCTickParts = {
  ctx: BridgeContext
  router: ThreadRouter | undefined
  relayFeatureNames: readonly string[]
  usageSentKey: string
  rememberUsageKey: (key: string) => void
}

/** workers.status for the app and the governor. */
export function tickOptionC(p: OptionCTickParts): void {
  const { ctx, relayFeatureNames } = p
  const r = p.router
  if (!r || ctx.mode !== 'live') return
  removalsOf(ctx).tick()
  ctx.dialogs?.tick()
  void stepJobsOf(ctx)
    .tick()
    .catch((e) => ctx.log.warn('jobs not looked at', { error: (e as Error).message }))
  ctx.session.pollMain()
  // a server of Main's session that needs a sign-in gets its card (mcp-signin-cards.ts): never rejects
  if (ctx.env.mainSdk) void raiseMcpSignInCards(ctx)
  const now = ctx.clock.now()
  const sdk = ctx.env.mainSdk ? sdkMainState(ctx.paths.home, now)?.state : undefined
  r.tick(
    (status) => ctx.transport.sendEphemeral(frames.workersStatusFrame(now, status)),
    (state) => ctx.transport.sendEphemeral(frames.sessionStateFrame(now, state, relayFeatureNames)),
    sdk?.session_id,
  )
  ctx.widgets?.tick() // the owner's lists, changed by any session or a scheduled job
  r.followTick() // the Lock Screen box's picture, from the status that tick built
  mcpServersTick(ctx, sdk?.session_id, now, relayFeatureNames)
  // a thread session's newer usage reading changes what main's state says: send it now, not at the mod's next change
  tellMainState(p, sdk)
}

/** Main's state as it is now, unless that is what was sent last: at each tick, and at once when its turn began or ended (server.ts). */
export function tellMainState(p: OptionCTickParts, known?: ReturnType<typeof withSdkMainTurn>): void {
  const { ctx, relayFeatureNames } = p
  const now = ctx.clock.now()
  const sdk = known ?? (ctx.env.mainSdk ? sdkMainState(ctx.paths.home, now)?.state : undefined)
  const main = withSdkMainTurn(ctx.mod.liveState(), sdk)
  if (main && ctx.usage) {
    const out = ctx.usage.forApp(main, now)
    const key = JSON.stringify(sdk ? out : out.rate_limits)
    if (key !== p.usageSentKey) {
      p.rememberUsageKey(key)
      ctx.transport.sendEphemeral(frames.sessionStateFrame(now, out, relayFeatureNames))
    }
  }
}
