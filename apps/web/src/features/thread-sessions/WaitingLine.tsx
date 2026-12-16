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
  const waiting = status?.threads.find((t) => t.thread_id === threadId)?.waiting
  if (!listed || !waiting) return null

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
