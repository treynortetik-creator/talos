// The window's content while the server has not heard the Mac (no one online, no last-seen time): "Not connected yet" and the one step to take, in
// place of an empty chat and an empty thread list that would read as "all is fine". "Never" is not claimed: a refused key
// and a server that lost its state look the same from here. A Mac that connected before and is away now is not this: the
// offline banner (threads/Banners.tsx) already says so. While the health snapshot reports a refused key, that message is
// shown instead of a step that could not fix it.
import type { PresenceT } from '@talos-app/protocol'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { startStep, useHost } from '../../lib/hostWords.ts'
import { Button } from '../../ui/index.ts'
import { Mascot } from '../../ui/Mascot.tsx'
import { MacMessageText, useHealthBanner } from './HealthBanner.tsx'

/**
 * The server answered (`connection` is online, so the presence is the server's, not the empty one a screen starts with) and it
 * has not heard the Mac: no one online, and no last-seen time.
 */
export function isNeverConnected(
  connection: string,
  presence: Pick<PresenceT, 'bridge_online' | 'last_seen'>,
): boolean {
  return connection === 'online' && !presence.bridge_online && presence.last_seen === null
}

export function useNeverConnected(): boolean {
  const connection = useTalos((s) => s.connection)
  const online = useTalos((s) => s.presence.bridge_online)
  const lastSeen = useTalos((s) => s.presence.last_seen)
  return isNeverConnected(connection, { bridge_online: online, last_seen: lastSeen })
}

export function NotConnectedYet() {
  const client = useTalosClient()
  const host = useHost()
  const agent = useTalos((s) => s.config?.agent.name) ?? 'Talos'
  const { info, loaded } = useHealthBanner()
  const refused = info?.kind === 'key_refused' ? info : null
  return (
    <section aria-label="Not connected yet" data-testid="not-connected-yet" className="grid place-items-center p-6">
      <div className="incised flex w-full max-w-[420px] flex-col items-center gap-4 rounded-card bg-surface p-7 text-center">
        <Mascot state="worried" size={104} name={agent} decorative />
        <h1 className="m-0 font-display text-2xl font-semibold">Not connected yet</h1>
        {refused ? (
          <div className="text-left text-sm">
            <MacMessageText cause={refused.text} next={refused.next} />
          </div>
        ) : (
          <>
            <p className="m-0 text-text-2">
              {host === 'mac'
                ? 'Talos on your Mac'
                : host === 'windows'
                  ? 'Talos on your PC'
                  : 'Talos on your computer'}{' '}
              has not connected to your server yet, so there is nothing to show here.
            </p>
            {/* the step waits for the health snapshot: a refused key needs another step, and it must not flash first */}
            {loaded && <p className="m-0">{startStep(host)}</p>}
          </>
        )}
        <p className="m-0 text-sm text-text-2">This page fills in by itself once it connects.</p>
        <Button variant="outline" onClick={() => client.reconnect()}>
          Check again
        </Button>
      </div>
    </section>
  )
}
