// The agent is disconnected but its computer is on and can still restart it (presence.restart_helper, #2181): one rule, one
// wording and one way to the restart for the thread banner, Home and Health (#2414). Never "wake your Mac" for that.
import { HELPER_RESTART_TEXT } from '@talos-app/protocol'
import type { ReactNode } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { capital, type HostWords, useHostWords } from '../../lib/hostWords.ts'
import { useShownConnection, useShownMacOnline } from '../../lib/linkShown.ts'
import { macPlace } from '../../lib/macPlace.ts'
import { Link } from '../../ui/link.tsx'
import { isWaitText, useAgentRestart } from '../agent-config/agentRestart.ts'
import { NOT_CONNECTED_LINE, useAgentRestartable, useWriteBlock } from '../settings/offline.ts'
import { useStoppedOnThisMac } from '../settings/thismac/agentNow.ts'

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

/**
 * In the Mac app's own window: the person stopped the agent of this Mac, so it is not "disconnected", and a restart would be refused. An agent in
 * a window takes its connection along when it stops; one without a window stays connected and says so itself (`presence.main`).
 */
export function useAgentStoppedHere(): boolean {
  const online = useShownConnection() === 'online'
  const up = useTalos((s) => s.presence.bridge_online)
  return useStoppedOnThisMac() && online && !up
}

export const AGENT_STOPPED_CAUSE = 'Your agent is off. You stopped it.'
export const agentStoppedNext = () => `Start is at the top of ${macPlace('agent')}.`

/** Leads to the Start this Mac draws: a web page never lifts the person's own Stop. */
export function StartHereLink() {
  return (
    <Link
      to="/settings/this-mac?section=mac-agent"
      className="inline-flex min-h-11 min-w-11 shrink-0 items-center px-1 font-semibold underline"
    >
      Start
    </Link>
  )
}

const agentAwayNext = (w: HostWords) =>
  `${capital(w.computer)} is on. If the agent does not come back in a minute, restart it.`

/** The Mac said no for a reason that is no fault: nothing is broken, so it is not said in red. */
const CALM: readonly string[] = [HELPER_RESTART_TEXT.owner_stopped, HELPER_RESTART_TEXT.superseded]

/** What a restart asked from here has to say: one line, which takes the place of the notice's next step. */
function useRestartLine(): { text: string; failed: boolean; broken: boolean } | null {
  const { pending, restarting, outcome } = useAgentRestart()
  if (pending === 'restart' || restarting) return { text: 'It’s back in about a minute.', failed: false, broken: false }
  if (!outcome || outcome.ok || outcome.action !== 'restart') return null
  if (isWaitText(outcome.text))
    return { text: 'It was restarted a moment ago. Give it two minutes.', failed: true, broken: false }
  return { text: outcome.text, failed: true, broken: !CALM.includes(outcome.text) }
}

/** The second line under "Your agent is disconnected.": what to do, or what the restart is doing. Its notice announces the change. */
export function AgentAwayNext() {
  const words = useHostWords()
  const line = useRestartLine()
  return <span className={line?.broken ? 'text-danger' : 'text-text-2'}>{line?.text ?? agentAwayNext(words)}</span>
}

/** The compact thread notice hides its second line until it is opened, so a restart that did not work is said under it. */
export function useRestartNote(): ReactNode {
  return useRestartLine()?.failed ? <AgentAwayNext /> : undefined
}

/**
 * Restarts right here, with the same signed request as Settings → Restart agent (agent-config/agentRestart.ts: one request per client,
 * so every place shows it as running and a second tap sends nothing). Says "Restarting…" until the agent is back. What came of it is
 * AgentAwayNext's line, never part of this button: beside it a sentence cannot wrap on a phone. It appears only where useAgentAway
 * allows it, so nothing asks first.
 */
export function RestartLink({ className }: { className?: string }) {
  const words = useHostWords()
  const block = useWriteBlock()
  const restartable = useAgentRestartable()
  const { pending, restarting, run } = useAgentRestart()
  const running = pending !== null || restarting
  return (
    <button
      type="button"
      aria-busy={running}
      onClick={() =>
        void run({ action: 'restart', block, viaHelper: restartable, words, offlineLine: NOT_CONNECTED_LINE })
      }
      className={className ?? 'inline-flex min-h-11 min-w-11 shrink-0 items-center px-1 font-semibold underline'}
    >
      {running ? 'Restarting…' : 'Restart'}
    </button>
  )
}
