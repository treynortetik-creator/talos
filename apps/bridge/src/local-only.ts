// A bridge without a relay serves the owner's chat and tools on this Mac. A supervised bridge picks up a relay through watchForRelay.
import { loadEnv } from './config.ts'
import type { BridgeContext } from './context.ts'
import type { HubServer } from './hub/server.ts'
import type { Inbound } from './inbound.ts'
import { startLocalChat } from './local-chat.ts'
import type { Logger } from './log.ts'
import { isOwnAddress } from './own-server-files.ts'
import type { ThreadRouter } from './router/router.ts'

const LOOK_EVERY_MS = 3000

export function startLocalOnly(
  status: { start(): void } | undefined,
  hub: Pick<HubServer, 'start'> | undefined,
  router: Pick<ThreadRouter, 'resume'> | undefined,
  log: Logger,
  ctx: BridgeContext,
  /** The bridge's watch list, closed with the bridge: the supervisor's own bridge adds a relay watch to it (watchForRelay). */
  watchers: Array<{ close(): void }>,
  inbound: Inbound | undefined,
  /** What the relay's poll does and this Mac needs too: setup's greeting, a note the agent has not had, a card that ran out, the pruning. */
  look: () => Promise<void>,
): void {
  log.info('no relay configured: running local-only until Join adds one')
  if (inbound)
    void startLocalChat(ctx, inbound)
      .then((chat) => {
        if (!chat) return
        if (ctx.closing) chat.close()
        else {
          watchers.push(chat)
          // the Mac app shows a schedule card itself and signs the answer (local-chat.ts), so schedules work without a relay
          if (process.platform === 'darwin') ctx.schedules?.onLocalOwner()
        }
      })
      .catch((e) => log.warn('local chat could not start', { error: (e as Error).message }))
  status?.start()
  hub?.start().catch((e) => log.warn('hub socket not started', { error: (e as Error).message }))
  router?.resume()
  let looking = false
  const timer = setInterval(() => {
    if (looking || ctx.closing) return
    looking = true
    void look()
      .catch((e) => log.warn('local look failed', { error: (e as Error).message }))
      .finally(() => {
        looking = false
      })
  }, LOOK_EVERY_MS)
  timer.unref?.()
  watchers.push({ close: () => clearInterval(timer) })
  // only the supervisor's own bridge: one a claude started must not end itself (it would take Main's tools down with it)
  if (ctx.independentOfMain)
    watchers.push(
      watchForRelay({
        relayUrl: () => loadEnv({ ...process.env, TALOS_APP_HOME: ctx.paths.home }).relayUrl,
        everyMs: 3000,
        onAdded: () => process.kill(process.pid, 'SIGTERM'),
        log,
      }),
    )
}

/**
 * A bridge the supervisor hosts, on the server inside the Mac app: when that server gets another address, or this Mac goes back to the
 * chat window (own-server.ts), the bridge ends itself and the new one reads bridge.env. Restarting Main alone left the old one dialling
 * an address where nothing is any more. Seen twice the same, so a join that is still writing is over.
 */
export function watchOwnAddress(ctx: BridgeContext, log: Logger, everyMs = 1500): { close(): void } | undefined {
  const was = ctx.env.relayUrl
  if (!ctx.independentOfMain || !was || !isOwnAddress(was)) return undefined
  const read = () => loadEnv({ ...process.env, TALOS_APP_HOME: ctx.paths.home }).relayUrl
  let last: string | undefined = was
  return watchForRelay({
    relayUrl: () => {
      const now = read()
      const moved = now !== was && now === last
      last = now
      return moved ? 'moved' : undefined
    },
    everyMs,
    onAdded: () => process.kill(process.pid, 'SIGTERM'),
    log,
  })
}

/**
 * A bridge the supervisor hosts stays up across Main restarts, so restarting Main would never give it the relay. It looks at
 * bridge.env every `everyMs` and, when a relay URL appears, calls `onAdded` once: the supervisor relaunches an exited bridge, and the
 * new process reads the relay and its key as any start does. Main keeps running and its tools follow the new bridge.
 */
export function watchForRelay(o: {
  relayUrl: () => string | undefined
  everyMs: number
  onAdded: () => void
  log: Logger
}): { close(): void } {
  let done = false
  const timer = setInterval(() => {
    if (done || !o.relayUrl()) return
    done = true
    clearInterval(timer)
    o.log.info('the relay address changed: restarting this bridge to follow it')
    o.onAdded()
  }, o.everyMs)
  timer.unref?.()
  return {
    close: () => {
      done = true
      clearInterval(timer)
    },
  }
}
