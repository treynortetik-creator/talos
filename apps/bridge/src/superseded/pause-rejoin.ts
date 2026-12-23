// What a bridge does when a newer one takes over its key (4409) and when its socket takes the slot back. The Bridge keeps the
// `superseded` flag; these two functions do the pausing and the restarting.
import { existsSync } from 'node:fs'
import type { BridgeContext } from '../context.ts'
import type { HubServer } from '../hub/server.ts'
import type { Logger } from '../log.ts'
import type { RelaySilence } from '../relay-silence.ts'
import type { StatusWriter } from '../status-file.ts'
import type { Tripwire } from '../tripwire.ts'

/** The parts of a bridge that stop while it is superseded and start again when it rejoins. */
export type SupersedeParts = {
  ctx: BridgeContext
  log: Logger
  statusWriter: StatusWriter | undefined
  silence: RelaySilence | undefined
  tripwire: Tripwire | undefined
  hub: HubServer | undefined
  /** Puts one system line in the default thread (a notification the agent hears); the caller builds the notification. */
  tell: (text: string, id: string) => Promise<void>
}

/**
 * 4409: a newer bridge took over. This process stays whole, like a live bridge whose socket dropped (replies and cards still go
 * over signed HTTP), and its socket asks back in on the backoff as a standby (relay-client.ts). What it must not do while
 * another bridge owns the key is paused here and restored by `rejoin`.
 */
export function pauseSuperseded(p: SupersedeParts): void {
  const { ctx, log } = p
  ctx.superseded = true
  log.warn('superseded', {})
  // D47: one `superseded` snapshot, then only a changed `relay.trouble`, and never over another living bridge's file
  p.statusWriter?.supersede()
  p.silence?.stop() // superseded on purpose: this bridge is no longer supposed to hold the relay socket
  // the newer bridge files problems now; this one must not write into the same folder
  ctx.problems?.stop()
  p.tripwire?.stop()
  log.setErrorTap?.(null)
  ctx.permission.closeAll()
  void p
    .tell(
      'Another bridge connected with this key. This session receives no app messages until that bridge is gone and this one reconnects; replies still work.',
      'superseded',
    )
    .catch(() => {})
}

/** The socket took the empty slot again: what `pauseSuperseded` stopped starts again, and the agent hears it. */
export function rejoin(p: SupersedeParts): void {
  const { ctx, log } = p
  ctx.superseded = false
  log.info('rejoined after being superseded', {})
  // a bridge in the same home took the hub socket file away while this one was paused: listen on a fresh one
  if (p.hub && !existsSync(p.hub.path))
    void p.hub
      .close()
      .then(() => p.hub?.start())
      .catch((e) => log.warn('hub socket not restarted', { error: (e as Error).message }))
  p.statusWriter?.resume()
  p.silence?.start()
  ctx.problems?.start()
  p.tripwire?.start()
  if (ctx.problems) log.setErrorTap?.(ctx.problems.tap)
  void p
    .tell('This session is connected to the app again; app messages reach it once more.', 'superseded-over')
    .catch(() => {})
}
