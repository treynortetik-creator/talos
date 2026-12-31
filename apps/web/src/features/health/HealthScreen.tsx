// Settings -> Health. A relay feature: reachable, and honest, with the Mac offline.
import { SCHEDULES_FEATURE } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { ago } from '../../lib/format.ts'
import { computerLabel, useHost, useHostWords } from '../../lib/hostWords.ts'
import { createHttp, HttpError } from '../../lib/http.ts'
import { useShownConnection } from '../../lib/linkShown.ts'
import { getShell } from '../../lib/native/shell.ts'
import { onOwnServer } from '../../lib/ownServer.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button } from '../../ui/index.ts'
import { Mascot } from '../../ui/Mascot.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { StatusDot } from '../../ui/StatusDot.tsx'
import { ReportProblem } from '../problems/ReportProblem.tsx'
import { Ticks } from '../schedules/shared.tsx'
import { behindIssueOf, UpdateSchedulerButton } from '../schedules/UpdateScheduler.tsx'
import { NOT_CONNECTED_LINE, useAgentRestartable } from '../settings/offline.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import {
  AGENT_AWAY_CAUSE,
  AGENT_STOPPED_CAUSE,
  AgentAwayNext,
  agentStoppedNext,
  RestartLink,
  StartHereLink,
  useAgentAway,
  useAgentStoppedHere,
} from './agentAway.tsx'
import { gatherDiagnosticsText } from './gather.ts'
import { limitsLine } from './limits.ts'
import { PermissionRelaySwitch } from './PermissionRelaySwitch.tsx'
import { type HealthRow, healthNotes, healthRows, NOBODY, type Tone, testOutcome, typingRows } from './rows.ts'
import { useHealthStatus } from './useHealthStatus.ts'

const http = createHttp()

const DOT: Record<Tone, 'solid' | 'half' | 'ring' | 'live'> = { ok: 'solid', warn: 'half', bad: 'live', idle: 'ring' }
const COLOR: Record<Tone, string> = { ok: 'text-ok', warn: 'text-warn', bad: 'text-danger', idle: 'text-text-2' }
const WORD: Record<Tone, string> = { ok: 'OK', warn: 'Needs a look', bad: 'Problem', idle: 'Not active' }

function Row({ row }: { row: HealthRow }) {
  return (
    <li
      data-testid={`health-row-${row.id}`}
      data-tone={row.tone}
      className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5"
    >
      <span className={cn('flex w-5 justify-center', COLOR[row.tone])}>
        <StatusDot shape={DOT[row.tone]} size={12} />
      </span>
      <span data-mask={row.id.startsWith('typing:') || undefined} className="w-28 shrink-0 text-sm font-semibold">
        {row.label}
      </span>
      <span data-mask={row.id === 'account' || undefined} className="min-w-[5.5rem] flex-1 text-sm text-text-2">
        {row.detail}
      </span>
      <span className="sr-only">{WORD[row.tone]}</span>
    </li>
  )
}

/** The Mac, the server and the queue between them: the page that used to be Settings -> Connection (audit D5). */
function ConnectionBlock({ agentAway }: { agentAway: boolean }) {
  const presence = useTalos((s) => s.presence)
  const connection = useShownConnection() // a short drop shows nothing (lib/linkShown.ts)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  // not connected, what this device last heard about the Mac is not current: it does not say the Mac is offline
  const host = useHost()
  const word = computerLabel(host)
  const words = useHostWords()
  const stoppedHere = useAgentStoppedHere()
  const mac =
    connection !== 'online'
      ? `${word}: not known until connected`
      : presence.bridge_online
        ? `${word} online`
        : stoppedHere
          ? `${word} on, agent off`
          : presence.restart_helper
            ? `${word} on, agent disconnected`
            : getShell() !== null
              ? 'Not connected to your server' // the Mac app's own window: this Mac is on, only its link is down
              : `${word} offline`
  const seen = presence.last_seen ? ` · last seen ${ago(presence.last_seen, now)}` : ''
  const line = 'flex min-h-11 items-center justify-between gap-3 border-b border-line px-4 py-2 text-sm'
  return (
    <div data-testid="connection-block" className="flex flex-col">
      {connection !== 'online' ? (
        // what follows is the relay's last report, from before this device lost its connection: say so, don't present it as now
        <p role="status" data-testid="health-not-connected" className="m-0 mb-2 text-sm text-text-2">
          {NOT_CONNECTED_LINE} The status below is from before.
        </p>
      ) : null}
      <h3 className="m-0 mb-1 text-base font-medium">Connection</h3>
      <div className={line}>
        <span>{word}</span>
        <span
          data-testid="mac-status"
          className={cn(
            'inline-flex items-center gap-1.5',
            presence.bridge_online && connection === 'online' ? 'text-ok' : 'text-text-2',
          )}
        >
          <StatusDot shape={presence.bridge_online && connection === 'online' ? 'solid' : 'ring'} />
          {mac}
          {seen}
        </span>
      </div>
      {agentAway || stoppedHere ? (
        <div data-testid="health-agent-away" role="status" className={line}>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span>{stoppedHere ? AGENT_STOPPED_CAUSE : AGENT_AWAY_CAUSE}</span>
            {stoppedHere ? <span className="text-text-2">{agentStoppedNext()}</span> : <AgentAwayNext />}
          </span>
          {stoppedHere ? <StartHereLink /> : <RestartLink />}
        </div>
      ) : null}
      <div className={line}>
        <span>Server</span>
        <span>{connection === 'online' ? 'Connected' : 'Not connected'}</span>
      </div>
      <div className={line}>
        <span>Waiting to deliver</span>
        <span>
          {presence.queue_depth} {presence.queue_depth === 1 ? 'message' : 'messages'} queued
        </span>
      </div>
    </div>
  )
}

/** Settings shown here: the relay limits (set on the server, so only a line). */
function ReadOnlySettings({ limits }: { limits: string | null }) {
  if (!limits) return null
  return (
    <div data-testid="health-readonly" className="flex flex-col gap-1">
      <h3 className="m-0 text-base font-medium">Server limits</h3>
      <p className="m-0 text-sm text-text-2" data-testid="relay-limits">
        {limits}. Set on your server.
      </p>
    </div>
  )
}

export function ToolApprovals() {
  const { state } = useHealthStatus()
  return <PermissionRelaySwitch declared={state.status?.beat?.permission_relay_declared} />
}

export function HealthScreen() {
  const { state, refresh } = useHealthStatus()
  const schedules = useFeature(SCHEDULES_FEATURE)
  const cached = useTalos((s) => s.schedules.snapshot?.health.state ?? null)
  const behind = useTalos((s) => behindIssueOf(s.schedules.snapshot?.health))
  const [updated, setUpdated] = useState<Said>('')
  const host = useHost()
  const [test, setTest] = useState<{ kind: 'idle' | 'sending' | 'sent' | 'failed'; text: string }>({
    kind: 'idle',
    text: '',
  })

  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle')

  const noPath = state.status?.relay_problems.includes('no_alert_path') ?? false
  const sendTest = async () => {
    setTest({ kind: 'sending', text: '' })
    try {
      const res = await http.json<{ push?: { sent: number; ok: number }; ntfy?: string } | undefined>(
        'POST',
        '/api/health/test',
      )
      setTest(testOutcome(res, noPath))
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) setTest({ kind: 'failed', text: NOBODY })
      else setTest({ kind: 'failed', text: "Couldn't send the test alert." })
    }
  }

  const status = state.status
  const keyRefused = Boolean(status && !status.bridge.online && status.bridge.auth_refused_at)
  const saidGone = status?.mac_problems.includes('bridge_offline') ?? false
  const agentAway = useAgentAway({ keyRefused, saidGone })
  const restartable = useAgentRestartable()
  const threads = useTalos((s) => s.threads)
  const workers = useWorkersStatus()
  const nameOf = (id: string) => threads.find((t) => t.id === id)?.name ?? id
  const rows = status
    ? [
        ...healthRows(status, {
          scheduler: schedules === 'off' ? undefined : { state: cached, behind: behind?.text },
          host,
          agentAway: restartable && !keyRefused,
          ownMac: getShell() !== null,
        }),
        ...typingRows(workers?.threads, nameOf),
      ]
    : []
  const copyDiagnostics = async () => {
    const text = gatherDiagnosticsText({
      rows,
      at: status?.at ?? null,
      relay: status?.relay.version ?? null,
      notes: status ? healthNotes(status, host).map((n) => `${n.text} (${n.why})`) : [],
    })
    try {
      await navigator.clipboard.writeText(text)
      setCopied('copied')
    } catch {
      setCopied('failed')
    }
  }
  const notes = status ? healthNotes(status, host) : []

  return (
    <section className="mx-auto flex w-full max-w-2xl flex-col gap-4" aria-labelledby="health-h">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="health-h" className="m-0 flex-1 font-display text-xl font-semibold">
          Connection details
        </h2>
        {!onOwnServer() && (
          <Button id="send-test-alert" variant="outline" onClick={sendTest} disabled={test.kind === 'sending'}>
            Send test alert
          </Button>
        )}
      </div>

      {test.kind === 'sent' && (
        <p role="status" className="m-0 text-sm text-text-2">
          {test.text}
        </p>
      )}
      {test.kind === 'failed' && (
        <p role="alert" className="m-0 text-sm font-medium text-danger">
          {test.text}
        </p>
      )}

      <ConnectionBlock agentAway={agentAway} />

      {state.phase === 'loading' && <p className="m-0 text-text-2">Checking…</p>}

      {state.phase === 'error' && rows.length > 0 && (
        <div data-testid="health-stale" className="flex items-center gap-3">
          <p role="alert" className="m-0 flex-1 text-sm font-medium text-danger">
            Couldn't load health.
          </p>
          <Button variant="outline" onClick={refresh}>
            Retry
          </Button>
        </div>
      )}

      {state.phase === 'error' && rows.length === 0 && (
        <div
          data-testid="health-error"
          className="mx-auto flex max-w-[420px] flex-col items-center gap-4 px-6 py-8 text-center"
        >
          <Mascot state="worried" size={96} decorative />
          <p role="alert" className="m-0 font-display text-xl font-semibold">
            Couldn't load health.
          </p>
          <Button variant="outline" onClick={refresh}>
            Retry
          </Button>
        </div>
      )}

      {rows.length > 0 && (
        <ul className="incised m-0 flex list-none flex-col divide-y divide-line overflow-hidden rounded-card bg-surface p-0">
          {rows.map((r) => (
            <Row key={r.id} row={r} />
          ))}
        </ul>
      )}

      {schedules !== 'off' && behind && (
        <div data-testid="scheduler-behind" className="flex flex-wrap items-center gap-3 text-sm">
          {behind.fix ? <Ticks text={behind.fix} /> : <UpdateSchedulerButton onResult={setUpdated} />}
        </div>
      )}
      {updated && <FailureNote said={updated} role="status" className="m-0 text-sm text-text-2" />}

      <ReadOnlySettings limits={status ? limitsLine(status.limits) : null} />

      {notes.map((n) => (
        <div key={n.text}>
          <p data-testid="health-note" className="m-0 text-sm text-text-2">
            {n.text}
          </p>
          <ShowDetails>
            <span className="text-sm">{n.why}</span>
          </ShowDetails>
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-3">
        <Button id="copy-diagnostics" variant="outline" onClick={() => void copyDiagnostics()}>
          Copy diagnostics
        </Button>
        {copied === 'copied' && (
          <p role="status" className="m-0 text-sm text-text-2">
            Copied. It holds versions and status only: no messages, no keys.
          </p>
        )}
        {copied === 'failed' && (
          <p role="alert" className="m-0 text-sm font-medium text-danger">
            Couldn't copy. Nothing was copied.
          </p>
        )}
      </div>
      <ReportProblem />
    </section>
  )
}
