import { dialogOf, READINESS_FEATURE, type ReadinessReport } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { hostWords, LINUX_PAIR, MAC_PHONE_LINK, PAIR_WAYS, PC_PAIR, useHost } from '../../lib/hostWords.ts'
import { getPlatform } from '../../lib/platform.ts'
import { Button } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { markFirstRun, runFirstRun } from '../agent-config/firstRun.ts'
import { SETUP_THREAD_ID } from '../agent-config/setupThread.ts'
import { isExpiredNow } from '../cards/logic.ts'
import { useRelayNow } from '../cards/util.ts'
import { tildePath, useFolderInfo } from '../thread-sessions/folders.ts'
import { WelcomeRows } from './WelcomeRows.tsx'

export function WelcomeScreen() {
  const client = useTalosClient()
  const nav = useNavigate()
  const host = useHost()
  const folder = useFolderInfo()
  const computer = hostWords(host).computer
  const pinned = useTalos((s) => s.devicePinned)
  const online = useTalos((s) => s.connection === 'online' && s.presence.bridge_online)
  const supported = useTalos(
    (s) => s.relayFeatures.includes(READINESS_FEATURE) && s.presence.features?.includes(READINESS_FEATURE),
  )
  const now = useRelayNow()
  const card = useTalos((s) =>
    s.cards.find((c) => c.state === 'pending' && !isExpiredNow(c, now) && dialogOf(c)?.signin_url),
  )
  const [report, setReport] = useState<ReadinessReport | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [starting, setStarting] = useState(false)
  const [pairHelp, setPairHelp] = useState(false)
  const canCheck = online && pinned && supported
  // Refresh after the last probe settles, so two checks never race. Leaving the page
  // or losing the connection discards that probe's eventual answer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Check again starts a new probe.
  useEffect(() => {
    setReport(null)
    setError('')
    if (!canCheck || !client.readReadiness) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = client.readReadiness
    async function check() {
      try {
        const next = await read()
        if (live) {
          setReport(next)
          setError('')
        }
      } catch {
        if (live) {
          setReport(null)
          setError('Could not check Claude. Try again.')
        }
      }
      if (live) timer = setTimeout(check, 30_000)
    }
    void check()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [client, canCheck, attempt])
  const start = async () => {
    setStarting(true)
    try {
      markFirstRun()
      const opened = await runFirstRun(client)
      nav(opened ? `/t/${SETUP_THREAD_ID}` : '/', { replace: true })
    } catch {
      setError('Setup could not start. Try again.')
      setStarting(false)
    }
  }
  const signin = card && (
    <Link className="underline" to={`/card/${card.id}`}>
      Sign in
    </Link>
  )
  const message = !online
    ? `Waiting for ${computer} to connect.`
    : !pinned
      ? 'Pair this device to check Claude.'
      : !supported
        ? 'Update Talos on your computer and server to check Claude.'
        : error
  return (
    <section className="mx-auto flex w-full max-w-lg flex-col gap-4 p-5" aria-labelledby="welcome-heading">
      <h1 id="welcome-heading" className="font-display text-2xl font-semibold">
        Welcome to Talos
      </h1>
      <WelcomeRows
        report={canCheck ? report : null}
        folder={folder.agentDir ? tildePath(folder.agentDir, folder.home ?? '') : null}
        busy={starting}
        computer={computer}
        paired={pinned && getPlatform().isIos()}
        pair={
          <Button variant="ghost" onClick={() => setPairHelp(!pairHelp)}>
            Pair a phone
          </Button>
        }
        signIn={signin}
        onStart={start}
      />
      {pairHelp && (
        <p className="text-sm">
          {host === 'mac' ? MAC_PHONE_LINK : host === 'windows' ? PC_PAIR : host === 'linux' ? LINUX_PAIR : PAIR_WAYS}
        </p>
      )}
      {!pinned && (
        <Link className="underline" to="/enroll">
          Pair this device
        </Link>
      )}
      {message && <p role="status">{message}</p>}
      {canCheck && (
        <Button variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
          Check again
        </Button>
      )}
    </section>
  )
}
