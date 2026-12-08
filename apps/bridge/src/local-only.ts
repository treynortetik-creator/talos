// A live bridge with no relay URL (a new install, before Join): it serves its tools and its local hub and talks to no relay.
// Nothing here opens a socket or reads a key. A relay added later (Join, or `talos-app init --relay-url`) is picked up by a new
// process: Join restarts Main, and a bridge the supervisor hosts ends itself (watchForRelay) so the supervisor relaunches it.
import { loadEnv } from './config.ts'
import type { BridgeContext } from './context.ts'
import type { HubServer } from './hub/server.ts'
import type { Logger } from './log.ts'
import type { ThreadRouter } from './router/router.ts'

export function startLocalOnly(
  status: { start(): void } | undefined,
  hub: Pick<HubServer, 'start'> | undefined,
  router: Pick<ThreadRouter, 'resume'> | undefined,
  log: Logger,
  ctx?: Pick<BridgeContext, 'independentOfMain' | 'paths'>,
  /** The bridge's watch list, closed with the bridge: the supervisor's own bridge adds a relay watch to it (watchForRelay). */
  watchers?: Array<{ close(): void }>,
): void {
  log.info('no relay configured: running local-only until Join adds one')
  status?.start()
  hub?.start().catch((e) => log.warn('hub socket not started', { error: (e as Error).message }))
  router?.resume()
  // only the supervisor's own bridge: one a claude started must not end itself (it would take Main's tools down with it)
  if (ctx?.independentOfMain)
    watchers?.push(
      watchForRelay({
        relayUrl: () => loadEnv({ ...process.env, TALOS_APP_HOME: ctx.paths.home }).relayUrl,
        everyMs: 3000,
        onAdded: () => process.kill(process.pid, 'SIGTERM'),
        log,
      }),
    )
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
    o.log.info('a relay was added: restarting this bridge to connect to it')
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
