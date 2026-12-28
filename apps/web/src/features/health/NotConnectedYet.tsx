import type { PresenceT } from '@talos-app/protocol'
import { useEffect, useRef } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { hostWords, startStep, useHost } from '../../lib/hostWords.ts'
import { liveBlockedCause, liveBlockedNext } from '../../lib/liveBlocked.ts'
import { getShell } from '../../lib/native/shell.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Mascot } from '../../ui/Mascot.tsx'
import { useNetworkAsk } from '../settings/thismac/agentNow.ts'
import { CHECK_SERVER, ConnectionDiagnosis } from './ConnectionDiagnosis.tsx'
import { macMessage } from './rows.ts'
import { MOVE_ON_MAC, SERVER_DOWN, useServerHint } from './serverHint.ts'
import { useHealthStatus } from './useHealthStatus.ts'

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
  const show = useTalos((s) => {
    if (s.presence.bridge_online || s.presence.last_seen !== null) return false
    if (s.connection === 'connecting') return null
    return isNeverConnected(s.connection, s.presence) || (!s.readySeq && !s.config && !s.threads.length && !s.lastSeq)
  })
  // A first dial has no diagnosis yet. Keep an existing diagnosis on screen through a retry.
  const previous = useRef(false)
  useEffect(() => {
    if (show !== null) previous.current = show
  }, [show])
  return show ?? previous.current
}

export function NotConnectedYet() {
  const client = useTalosClient()
  const host = useHost()
  const agent = useTalos((s) => s.config?.agent.name) ?? 'Talos'
  const real = useTalos((s) => s.connection)
  const reached = real === 'online'
  const liveBlocked = useConnectionMeta((m) => m.liveBlocked ?? false)
  const blocked = reached ? false : liveBlocked
  const connection = blocked ? 'unreachable' : real // the next dial is as blocked as the last one
  const health = useFeature('health/1') === 'on' && reached
  const { state, refresh } = useHealthStatus(undefined, health)
  const status = health && state.phase === 'ready' ? state.status : null
  const ownMac = getShell() !== null // the Mac app's own window: "this Mac", not "your Mac is offline"
  const refused =
    status?.bridge.auth_refused_at && !status.bridge.online ? macMessage('key_refused', { host, ownMac }) : null
  const network = useNetworkAsk()
  const byNetwork = reached ? undefined : network
  const hint = useServerHint() && !reached && !blocked && !byNetwork && connection !== 'offline'
  const headline = byNetwork
    ? byNetwork.reason
    : blocked
      ? liveBlockedCause(blocked)
      : connection === 'connecting'
        ? 'Connecting to your server…'
        : !reached
          ? "Can't reach your server."
          : status?.bridge.online
            ? 'Your computer has connected to the server.'
            : (refused?.cause ?? `Talos on ${hostWords(host).computer} has not connected to your server yet.`)
  const step = byNetwork
    ? `Ask your IT team: "${byNetwork.ask}"`
    : blocked
      ? liveBlockedNext()
      : connection === 'connecting'
        ? 'Wait for the connection check to finish.'
        : !reached
          ? CHECK_SERVER
          : status?.bridge.online
            ? 'Wait for this device to catch up, or retry now.'
            : (refused?.next ??
              (health && state.phase === 'loading' ? 'Checking the server for a connection problem…' : startStep(host)))
  return (
    <section
      aria-label="Not connected yet"
      data-testid="not-connected-yet"
      className="grid place-items-center p-4 sm:p-6"
    >
      <div className="incised flex w-full max-w-[420px] flex-col items-center gap-3 rounded-card bg-surface p-5 text-center sm:p-7">
        <Mascot state="worried" size={64} name={agent} decorative />
        <h1 className="m-0 font-display text-2xl font-semibold">Not connected yet</h1>
        <p className="m-0 text-text-2">{hint ? SERVER_DOWN : headline}</p>
        <ConnectionDiagnosis
          connection={connection}
          status={status}
          step={hint ? MOVE_ON_MAC : step}
          ask={byNetwork?.ask}
          onRetry={() => {
            if (health) refresh()
            client.reconnect()
          }}
        />
      </div>
    </section>
  )
}
