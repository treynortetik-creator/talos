// The thread's persistent line for messages its own session did not take (no automatic hand-over to Main, 12-15): "2 messages waiting ·
// Have Main take it". It stays while anything is parked, so a parked message can always be found, and goes when nothing is. The button
// sends `main_take` with the hash of the list shown; the Mac refuses a list that has changed and says so here. Shown only when the relay
// lists MAIN_TAKE_FEATURE: an older relay refuses the whole action frame. Words are provisional and live in this file.
import { MAIN_TAKE_FEATURE } from '@talos-app/protocol'
import { type ReactNode, useState } from 'react'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Button } from '../../ui/index.ts'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { useWriteBlock } from '../settings/offline.ts'
import {
  type ControlOutcome,
  startFailureDetail,
  useThreadSessionsController,
  useThreadSessionView,
  useWorkersStatus,
  workerLine,
} from './store.ts'
import { useThreadAgent } from './threadAgent.ts'
import { UNTYPEABLE } from './words.ts'

export const waitingWords = (count: number): string => `${count} ${count === 1 ? 'message' : 'messages'} waiting`
export const TAKE_LABEL = 'Have Main take it'

export function WaitingLine({ threadId }: { threadId: string }) {
  const host = useHost()
  const ctl = useThreadSessionsController()
  const status = useWorkersStatus()
  const listed = useFeature(MAIN_TAKE_FEATURE) === 'on'
  const blocked = useWriteBlock()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<ControlOutcome | null>(null)
  // the status the owner took from: once the Mac accepted the take, the button stays off until a NEWER status arrives (it drops the line, or
  // shows the list as it is now), so a second tap never goes out with the hash of a list that is already being taken
  const [spentOn, setSpentOn] = useState<unknown>(null)
  const other = useThreadAgent(threadId) // Main is Claude: another agent's messages are never its to take
  const waiting = status?.threads.find((t) => t.thread_id === threadId)?.waiting
  if (!listed || !waiting || other) return null

  const take = async () => {
    setBusy(true)
    setFailed(null)
    const shown = status
    const o = await ctl.control(threadId, 'main_take', waiting.ids_hash)
    setBusy(false)
    if (o.ok) setSpentOn(shown)
    else setFailed(o)
  }
  return (
    <div
      data-testid="waiting-line"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-3 py-1"
    >
      <p className="m-0 min-w-0 flex-1 break-words text-sm text-text-2">{waitingWords(waiting.count)}</p>
      <Button
        variant="outline"
        className="shrink-0"
        disabled={busy || blocked !== null || spentOn === status}
        onClick={() => void take()}
      >
        {busy ? 'Asking Main…' : TAKE_LABEL}
      </Button>
      {failed && (
        <p role="alert" className="m-0 basis-full break-words text-xs text-danger">
          {placeWords(failed.text, host)}
        </p>
      )}
    </div>
  )
}

/** A thread's agent that is stuck, with the one thing that helps. Talos has restarted it by itself where it could; this is for when that did not help. */
export function StuckLine({ threadId, name }: { threadId: string; name: string }) {
  const status = useWorkersStatus()
  if (status?.threads.find((t) => t.thread_id === threadId)?.needs_you?.kind !== UNTYPEABLE) return null
  return (
    <RestartLine threadId={threadId} name={name} testId="stuck-line">
      <p className="m-0 min-w-0 flex-1 break-words text-sm text-text-2">
        <span data-mask>{name}</span> is stuck and can't read your messages.
      </p>
    </RestartLine>
  )
}

/** A thread that did not start: why, what to do, and Restart (a new message may start it too: the Mac's words say so). What waits goes out by itself then. */
export function NotStartedLine({ threadId, name }: { threadId: string; name: string }) {
  const host = useHost()
  const online = useWorkersStatus()?.supervisor_online === true
  const { dedicated, worker } = useThreadSessionView(threadId)
  if (!dedicated || !online || worker?.state !== 'failed' || worker.error !== 'start_failed') return null
  const detail = startFailureDetail(worker)
  const waits = worker.waiting?.count ?? 0
  return (
    // a start that fails again is a new line: its button works again
    <RestartLine key={worker.error_at} threadId={threadId} name={name} testId="not-started-line">
      <div className="min-w-0 flex-1 text-sm text-text-2">
        <p className="m-0 break-words">
          <span data-mask>{workerLine(worker, host, name).replace(/\.?$/, '.')}</span>
          {waits > 0 && ` Your waiting ${waits === 1 ? 'message goes' : 'messages go'} out then.`}
        </p>
        {detail && (
          <ShowDetails>
            <code>{detail}</code>
          </ShowDetails>
        )}
      </div>
    </RestartLine>
  )
}

function RestartLine(p: { threadId: string; name: string; testId: string; children: ReactNode }) {
  const host = useHost()
  const ctl = useThreadSessionsController()
  const blocked = useWriteBlock()
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<ControlOutcome | null>(null)

  const restart = async () => {
    setBusy(true)
    setOutcome(null)
    setOutcome(await ctl.control(p.threadId, 'restart'))
    setBusy(false)
  }
  return (
    <div data-testid={p.testId} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-3 py-1">
      {p.children}
      <Button
        variant="outline"
        className="shrink-0"
        disabled={busy || blocked !== null || outcome?.ok === true}
        onClick={() => void restart()}
      >
        Restart <span data-mask>{p.name}</span>
      </Button>
      {outcome && (
        <p
          role={outcome.ok ? 'status' : 'alert'}
          className={`m-0 basis-full break-words text-xs ${outcome.ok ? 'text-text-2' : 'text-danger'}`}
        >
          {placeWords(outcome.text, host)}
        </p>
      )}
    </div>
  )
}
