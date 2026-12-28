// Top-of-screen state banners (8.7): network offline, relay unreachable, Mac offline, device not confirmed, and Claude not
// signed in on the agent's computer (presence.main, from the supervisor's state: the computer is on, but nothing answers).

import { useEffect, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { hostSteps, PAIR_WAYS, phoneLinkStep, placeWords, useHost, useHostWords } from '../../lib/hostWords.ts'
import { useShownConnection, useShownMacOnline } from '../../lib/linkShown.ts'
import { liveBlockedCause, liveBlockedNext } from '../../lib/liveBlocked.ts'
import { getShell } from '../../lib/native/shell.ts'
import { onOwnServer } from '../../lib/ownServer.ts'
import { Button } from '../../ui/index.ts'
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
  useRestartNote,
} from '../health/agentAway.tsx'
import { CopyForIT } from '../health/CopyForIT.tsx'
import { HealthLink, useHealthBannerInfo } from '../health/HealthBanner.tsx'
import { useRelayLimits } from '../health/limits.ts'
import { macMessage, OWN_LINK_DOWN, presenceMacState } from '../health/rows.ts'
import { MOVE_ON_MAC, SERVER_DOWN, useServerHint } from '../health/serverHint.ts'
import { useNetworkAsk, useOffersAnotherServer } from '../settings/thismac/agentNow.ts'
import { type BannerEntry, BannerLine } from './BannerLine.tsx'
import { StartAgentButton } from './StartAgentButton.tsx'

function Countdown({ at }: { at: number | null }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [])
  if (!at) return null
  return <> Retrying in {Math.max(0, Math.ceil((at - now) / 1000))} s…</>
}

export function Banners() {
  const client = useTalosClient()
  // a short drop shows nothing (lib/linkShown.ts): the banners follow the link as shown, not as it is this second
  const connection = useShownConnection()
  const realPresence = useTalos((s) => s.presence)
  const macShown = useShownMacOnline()
  const presence = macShown === realPresence.bridge_online ? realPresence : { ...realPresence, bridge_online: macShown }
  const pinned = useTalos((s) => s.devicePinned)
  const deviceId = useTalos((s) => s.deviceId)
  const retryAt = useConnectionMeta((m) => m.retryAt)
  const netDown = useConnectionMeta((m) => m.networkOffline)
  const netOffline = netDown && connection !== 'online'
  const words = useHostWords()
  const host = useHost()
  // dropped turns into asleep with the clock, not only when a frame arrives
  const [nowMs, setNowMs] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])
  // the health notice (a refused key, or gone for a while) already says what the Mac banner would: say it once
  const health = useHealthBannerInfo()
  const healthOwnsMac = health?.kind === 'key_refused' || health?.kind === 'bridge_offline'
  const restartNote = useRestartNote()
  const agentAway = useAgentAway({
    keyRefused: health?.kind === 'key_refused',
    saidGone: health?.kind === 'bridge_offline',
  })
  const stoppedHere = useAgentStoppedHere()
  const blocked = useNetworkBlocked()
  const network = useNetworkAsk()
  // the Mac app's own window: the owner is sitting at the Mac, so the words are about this Mac
  const shell = getShell()
  const ownMac = shell !== null
  const offer = useOffersAnotherServer()
  const ownDown = OWN_LINK_DOWN[onOwnServer() ? 'own_server' : 'no_server']
  const hint = useServerHint()
  const entries: BannerEntry[] = []

  if (netOffline || connection === 'offline') {
    entries.push({
      key: 'net',
      icon: 'worried',
      // without a network report from macOS, 'offline' is the session ending, not the internet
      ...(ownMac && netOffline
        ? { cause: OWN_LINK_DOWN.no_network.cause, detail: OWN_LINK_DOWN.no_network.next }
        : {
            cause: ownMac
              ? "You're offline. Messages will send when you're back."
              : "You're offline. Messages send later.",
          }),
      action: retryButton('Retry', () => client.reconnect()),
    })
  } else if (shell && offer && connection === 'unreachable') {
    entries.push({
      key: 'relay',
      icon: 'worried',
      wrap: true,
      cause: (
        <span className="flex flex-wrap items-center gap-2 py-1">
          <span className="min-w-0 grow basis-[32rem]">
            {SERVER_DOWN} If it's gone for good, you can move to another one; your messages, threads and schedules stay.
          </span>
          <span className="flex flex-wrap gap-2">
            <Button
              className="px-3"
              data-talos-setting="join_server" // the Mac app takes only a person's own press on it
              onClick={() =>
                shell.bridge.send({ type: 'mac_settings_open', section: 'setup', row: 'join_server', sheet: true })
              }
            >
              Use another server…
            </Button>
            {retryButton('Retry now', () => client.reconnect())}
          </span>
        </span>
      ),
    })
  } else if (network && connection === 'unreachable') {
    entries.push({
      key: 'relay',
      icon: 'worried',
      cause: network.reason,
      detail: (
        <>
          Talos keeps trying by itself. Ask your IT team: "{network.ask}"
          <Countdown at={retryAt} />
        </>
      ),
      action: (
        <span className="inline-flex flex-wrap justify-end gap-2">
          <CopyForIT ask={network.ask} />
          {retryButton('Retry now', () => client.reconnect())}
        </span>
      ),
    })
  } else if (blocked) {
    // also while a first dial hangs ('connecting'): on such a network that is nearly all the time
    entries.push({
      key: 'relay',
      icon: 'worried',
      cause: liveBlockedCause(blocked),
      detail: liveBlockedNext(),
      action: retryButton('Retry now', () => client.reconnect()),
    })
  } else if (connection === 'unreachable' && hint) {
    entries.push({
      key: 'relay',
      icon: 'worried',
      cause: SERVER_DOWN,
      note: MOVE_ON_MAC,
      detail: MOVE_ON_MAC,
      action: retryButton('Retry now', () => client.reconnect()),
    })
  } else if (connection === 'unreachable') {
    entries.push({
      key: 'relay',
      icon: 'worried',
      cause: ownMac ? ownDown.cause : "Can't reach your server.",
      detail: ownMac ? (
        <>
          {ownDown.next}
          <Countdown at={retryAt} />
        </>
      ) : retryAt ? (
        <Countdown at={retryAt} />
      ) : undefined,
      action: retryButton('Retry now', () => client.reconnect()),
    })
  } else if (connection === 'online' && deviceId && !pinned) {
    entries.push({
      key: 'pin',
      icon: 'clock',
      cause: placeWords('Waiting for your Mac to confirm this device.', host),
      detail:
        host === 'mac' ? (
          <>
            If your Mac isn't asking: {phoneLinkStep()} to start again, open the new link here, and confirm the four
            words on your Mac. Your Mac needs to be on.
          </>
        ) : (
          <>
            If your computer isn't asking: start again on it ({PAIR_WAYS}), then open the new link here. Your computer
            needs to be on.
          </>
        ),
    })
  }
  const macState =
    connection === 'online'
      ? presenceMacState(presence.bridge_online, presence.last_seen, nowMs, presence.superseded === true)
      : null
  const { bufferDays } = useRelayLimits(macState !== null) // fetched only once the Mac banner has something to say
  // the agent is away but its computer answers: never "your Mac is offline", and the restart is one tap away
  if (stoppedHere) {
    entries.push({
      key: 'stopped',
      testId: 'stopped-banner',
      icon: 'clock',
      cause: AGENT_STOPPED_CAUSE,
      detail: agentStoppedNext(),
      action: <StartHereLink />,
    })
  } else if (agentAway) {
    entries.push({
      key: 'mac',
      testId: 'mac-banner',
      kind: 'agent_disconnected',
      icon: 'worried',
      cause: AGENT_AWAY_CAUSE,
      detail: <AgentAwayNext />,
      note: restartNote,
      action: <RestartLink />,
    })
  } else if (macState && !healthOwnsMac) {
    const m = macMessage(macState, { lastSeen: presence.last_seen, bufferDays, host, ownMac })
    entries.push({ key: 'mac', testId: 'mac-banner', kind: m.kind, icon: 'worried', cause: m.cause, detail: m.next })
  }
  if (connection === 'online' && presence.bridge_online && presence.main === 'signin' && words.signin) {
    entries.push({ key: 'signin', testId: 'signin-banner', icon: 'worried', cause: words.signin })
  }
  if (connection === 'online' && presence.bridge_online && presence.main === 'stopped') {
    entries.push({
      key: 'stopped',
      testId: 'stopped-banner',
      icon: 'clock',
      cause: 'Your agent is stopped.',
      action: <StartAgentButton />,
    })
  }
  if (connection === 'online' && presence.bridge_online && presence.superseded) {
    entries.push({
      key: 'two-bridges',
      testId: 'bridge-notice',
      icon: 'clock',
      cause: "Talos on another computer took your Mac's place.",
      detail: hostSteps(host).rotate,
    })
  }
  // never beside a sentence that says otherwise: the computer is on, or nothing current is known about it
  if (health && !((stoppedHere || agentAway || blocked) && health.kind === 'bridge_offline')) {
    entries.push({
      key: 'health',
      testId: 'health-banner',
      kind: health.kind,
      icon: 'worried',
      cause: health.text,
      detail:
        health.kind === 'key_refused' ? (
          <>
            {health.next}
            <details>
              <summary>Details</summary>
              {hostSteps(host).keyDetail}
            </details>
          </>
        ) : (
          health.next
        ),
      // in a narrow column its two words stack, so the line keeps room for what is wrong
      action: (
        <HealthLink className="inline-flex min-h-11 w-min shrink-0 items-center px-1 font-semibold leading-tight underline @md:w-auto" />
      ),
    })
  }
  return <BannerLine entries={entries} />
}

function retryButton(label: string, onClick: () => void) {
  return (
    <Button variant="outline" className="px-3" onClick={onClick}>
      {label}
    </Button>
  )
}
