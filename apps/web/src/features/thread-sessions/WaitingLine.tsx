// The thread's persistent line for messages its own session did not take (no automatic hand-over to Main, 12-15): "2 messages waiting ·
// Have Main take it". It stays while anything is parked, so a parked message can always be found, and goes when nothing is. The button
// sends `main_take` with the hash of the list shown; the Mac refuses a list that has changed and says so here. Shown only when the relay
// lists MAIN_TAKE_FEATURE: an older relay refuses the whole action frame. Words are provisional and live in this file.
import { MAIN_TAKE_FEATURE } from '@talos-app/protocol'
import { useState } from 'react'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Button } from '../../ui/index.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { type ControlOutcome, useThreadSessionsController, useWorkersStatus } from './store.ts'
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
  const host = useHost()
  const ctl = useThreadSessionsController()
  const status = useWorkersStatus()
  const blocked = useWriteBlock()
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<ControlOutcome | null>(null)
  if (status?.threads.find((t) => t.thread_id === threadId)?.needs_you?.kind !== UNTYPEABLE) return null

  const restart = async () => {
    setBusy(true)
    setOutcome(null)
    setOutcome(await ctl.control(threadId, 'restart'))
    setBusy(false)
  }
  return (
    <div
      data-testid="stuck-line"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-3 py-1"
    >
      <p className="m-0 min-w-0 flex-1 break-words text-sm text-text-2">
        {name} is stuck and can't read your messages.
      </p>
      <Button
        variant="outline"
        className="shrink-0"
        disabled={busy || blocked !== null || outcome?.ok === true}
        onClick={() => void restart()}
      >
        Restart {name}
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
