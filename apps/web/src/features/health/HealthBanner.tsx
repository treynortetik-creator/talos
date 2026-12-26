// Home banner: `mod_quiet`, a refused key, and `bridge_offline` outside the quiet window, each with
// its cause and next step (rows.ts macMessage). It polls on its own (60 s) so the shell can drop it anywhere. It reports what
// it shows to its parent so the presence banner next to it does not say the same thing twice (D40).
import { isQuiet } from '@talos-app/protocol'
import { type ReactNode, useEffect, useLayoutEffect, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useHost } from '../../lib/hostWords.ts'
import { useMacNewsWaits } from '../../lib/linkShown.ts'
import { liveBlockedCause, liveBlockedNext } from '../../lib/liveBlocked.ts'
import { getShell } from '../../lib/native/shell.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Link } from '../../ui/link.tsx'
import {
  AGENT_AWAY_CAUSE,
  AGENT_STOPPED_CAUSE,
  AgentAwayNext,
  agentStoppedNext,
  RestartLink,
  StartHereLink,
  useAgentAway,
  useAgentStoppedHere,
  useNetworkBlocked,
} from './agentAway.tsx'
import { bannerFor, type HealthBannerInfo } from './rows.ts'
import { fetchStatus } from './useHealthStatus.ts'

/** Cause on the first line, the next step under it. Shared by this banner and the presence banner. */
export function MacMessageText({ cause, next }: { cause: string; next: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col gap-1">
      <span>{cause}</span>
      <span className="text-text-2">{next}</span>
    </div>
  )
}

/** The health notice, or null: polls /status every 60 s behind the feature flag. `onShowing` hears its kind before paint. */
export function useHealthBannerInfo(
  onShowing?: (kind: HealthBannerInfo['kind'] | null) => void,
): HealthBannerInfo | null {
  return useHealthBanner(onShowing).info
}

/** The same, with whether the first answer is in: a screen that must not guess before it knows waits for `loaded`. */
export function useHealthBanner(onShowing?: (kind: HealthBannerInfo['kind'] | null) => void): {
  info: HealthBannerInfo | null
  loaded: boolean
} {
  const on = useFeature('health/1') === 'on'
  const [answered, setAnswered] = useState(false)
  const config = useTalos((s) => s.config)
  const host = useHost()
  const [read, setInfo] = useState<HealthBannerInfo | null>(null)
  // the status is up to a minute old: once the live link says the agent is back, "offline" is over
  const agentBack = useTalos((s) => s.connection === 'online' && s.presence.bridge_online)
  // and while the link is down, it waits until it is known whether the network is to blame; once that is said, it is not in the way
  const blocked = useNetworkBlocked()
  const waits = useMacNewsWaits() && !blocked
  const info = (agentBack || waits) && read?.kind === 'bridge_offline' ? null : read
  // and it does not come back with the next short drop: only a new status can say it again
  useEffect(() => {
    if (agentBack) setInfo((i) => (i?.kind === 'bridge_offline' ? null : i))
  }, [agentBack])

  useEffect(() => {
    if (!on) return
    let alive = true
    const look = () =>
      fetchStatus().then(
        (s) => {
          const quiet = config ? isQuiet(new Date(), config.quiet_window, config.timezone) : false
          if (!alive) return
          setInfo(bannerFor(s, quiet, undefined, host, getShell() !== null))
          setAnswered(true)
        },
        () => {
          if (!alive) return
          setInfo(null)
          setAnswered(true)
        },
      )
    look()
    const t = setInterval(look, 60_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [on, config, host])

  const kind = info?.kind ?? null
  // layout effect: the presence banner steps aside before the screen paints, so there is never a frame with both
  useLayoutEffect(() => {
    onShowing?.(kind)
    return () => onShowing?.(null)
  }, [kind, onShowing])
  return { info, loaded: !on || answered }
}

/** The health notice's link, named as the page it opens. */
export function HealthLink({ className }: { className?: string }) {
  return (
    <Link to="/settings/health" className={className ?? 'shrink-0 font-semibold underline'}>
      Connection details
    </Link>
  )
}

/** The health notice on its own (Home). Thread-style screens fold it into the compact line (threads/Banners.tsx). */
export function HealthBanner({ onShowing }: { onShowing?: (kind: HealthBannerInfo['kind'] | null) => void }) {
  const info = useHealthBannerInfo(onShowing)
  // the same as the thread banner (threads/Banners.tsx): the computer is on, so the restart and never "wake your Mac"
  const agentAway = useAgentAway({
    keyRefused: info?.kind === 'key_refused',
    saidGone: info?.kind === 'bridge_offline',
  })
  const stoppedHere = useAgentStoppedHere()
  const blocked = useNetworkBlocked()
  if (stoppedHere)
    return <Notice kind="stopped" cause={AGENT_STOPPED_CAUSE} next={agentStoppedNext()} action={<StartHereLink />} />
  if (agentAway)
    return (
      <Notice kind="agent_disconnected" cause={AGENT_AWAY_CAUSE} next={<AgentAwayNext />} action={<RestartLink />} />
    )
  if (!info) return null
  if (blocked && info.kind === 'bridge_offline')
    return <Notice kind="network_blocked" cause={liveBlockedCause(blocked)} next={liveBlockedNext()} />
  return <Notice kind={info.kind} cause={info.text} next={info.next} action={<HealthLink />} />
}

function Notice({ kind, cause, next, action }: { kind: string; cause: string; next: ReactNode; action?: ReactNode }) {
  return (
    <div
      role="status"
      data-testid="health-banner"
      data-kind={kind}
      className="flex flex-wrap items-start gap-3 bg-surface-2 px-4 py-2.5 text-sm"
    >
      {/* with big text on a phone the link goes under the words instead of squeezing them into a thin column */}
      <div className="flex min-w-[min(100%,14rem)] flex-1">
        <MacMessageText cause={cause} next={next} />
      </div>
      {action}
    </div>
  )
}
