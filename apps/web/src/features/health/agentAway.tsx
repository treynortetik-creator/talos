// The agent is disconnected but its computer is on and can still restart it (presence.restart_helper, #2181): one rule, one
// wording and one way to the restart for the thread banner, Home and Health (#2414). Never "wake your Mac" for that.
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { capital, type HostWords } from '../../lib/hostWords.ts'
import { useShownConnection, useShownMacOnline } from '../../lib/linkShown.ts'
import { Link } from '../../ui/link.tsx'
import { useAgentRestartable } from '../settings/offline.ts'

/**
 * This device is connected, the agent is not, and its computer can restart it. `keyRefused`: the server turned the computer's key
 * away, which a restart does not repair and which has its own message. `saidGone`: the server's status already calls the agent gone
 * (minutes, by its own clock), so the wait that hides a short drop (lib/linkShown.ts) has nothing left to hide: an app that has
 * just been opened would otherwise say "your Mac is offline" for its first 30 seconds.
 */
export function useAgentAway({ keyRefused, saidGone }: { keyRefused: boolean; saidGone: boolean }): boolean {
  const online = useShownConnection() === 'online'
  const macShown = useShownMacOnline()
  const restartable = useAgentRestartable()
  return online && (saidGone || !macShown) && restartable && !keyRefused
}

/**
 * The network blocks the live connection while plain requests get through (lib/liveBlocked.ts): a health notice about the Mac can
 * still arrive, but whether the computer is on is not known, and the owner can only act on the network.
 */
export function useNetworkBlocked(): 'maybe' | 'yes' | false {
  const connection = useShownConnection()
  const blocked = useConnectionMeta((m) => m.liveBlocked ?? false)
  const offline = useConnectionMeta((m) => m.networkOffline)
  return connection !== 'online' && connection !== 'offline' && !offline && blocked
}

export const AGENT_AWAY_CAUSE = 'Your agent is disconnected.'
export const agentAwayNext = (w: HostWords) =>
  `${capital(w.computer)} is on. If the agent does not come back in a minute, restart it.`

/** To Restart agent, which says what happens after the tap (agent-config/AgentRecover.tsx). */
export function RestartLink({ className }: { className?: string }) {
  return (
    <Link
      to="/settings/agent-threads?section=agent"
      className={className ?? 'inline-flex min-h-11 shrink-0 items-center px-1 font-semibold underline'}
    >
      Restart
    </Link>
  )
}
