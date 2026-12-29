import {
  type FrameOf,
  MAIN_REWIND_FEATURE,
  type MessageT,
  ownValue,
  REWIND_FEATURE,
  sharedRewinds,
} from '@talos-app/protocol'
import { useCallback, useState } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/dialog.tsx'
import { Button } from '../../ui/index.ts'
import { hasSdkSession, useBridgeRewind, useThreadSessionsController } from '../thread-sessions/store.ts'

/** "Rewind chat" of a thread: whether its messages offer it, how a row starts it (the same preview for the question and the tap), and its question. */
export function useRewind(threadId: string) {
  const session = useThreadSessionsController()
  const workerStatus = useStore(session.store, (s) => s.status)
  const relayMain = useTalos((s) => s.relayFeatures.includes(MAIN_REWIND_FEATURE))
  const isMain = useTalos((s) => s.config?.default_thread === threadId)
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  const hidden = usePrivateDetailsHidden()
  const bridgeRewind = useBridgeRewind()
  const relayRewind = useFeature(REWIND_FEATURE) === 'on'
  const main = isMain && workerStatus?.main_rewind?.thread_id === threadId ? workerStatus.main_rewind : undefined
  const enabled =
    relayRewind && bridgeRewind === 'on' && (isMain ? relayMain && !!main : hasSdkSession(thread, workerStatus))
  const [preview, setPreview] = useState<FrameOf<'thread.session.control'>['main_rewind']>()
  const [target, setTarget] = useState<MessageT | null>(null)
  const failed = useConnectionMeta((s) => s.failed)
  const waiting = useTalos(
    (s) =>
      target && s.waitingFiles && ownValue(s.messages, threadId)?.some((m) => s.waitingFiles?.[m.id] && !failed[m.id]),
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const start = useCallback(
    (m: MessageT) => {
      setError('')
      setPreview(main && m.seq ? { ...main, after: m.seq } : undefined)
      setTarget(m)
    },
    [main],
  )
  const names = preview && sharedRewinds(preview.shared, preview.after).map((t) => t.name)
  const confirm = async () => {
    if (!target || busy) return
    // the Mac may have changed while the question was open: an older one refuses the action and never answers
    if (bridgeRewind === 'old') return setError('Update Talos on your Mac to rewind this chat.')
    if (bridgeRewind === 'waiting')
      return setError('Talos is not connected to your Mac yet. Wait a moment, then try again.')
    if (!enabled || !!preview !== isMain) return setError('The chat changed. Close this and try again.')
    setBusy(true)
    setError('')
    const result = await session.control(threadId, 'rewind', target.id, preview)
    setBusy(false)
    if (result.ok) setTarget(null)
    else setError(result.text)
  }
  const dialog = (
    <Dialog
      open={target?.thread_id === threadId}
      onOpenChange={(open) => {
        if (!open && !busy) setTarget(null)
      }}
    >
      <DialogContent>
        <DialogTitle className="break-words">
          {hidden && thread ? `Rewind “${thread.name}”?` : 'Rewind chat?'}
        </DialogTitle>
        <DialogDescription className="break-words">
          The agent will pick up from this message. Later messages will stay here in gray. Any work the agent already
          did, including changes to files, stays as it is.
          {waiting && ' Photos that are still waiting are sent afterwards.'}
          {names?.length ? (
            <> The agent will also forget later messages in {new Intl.ListFormat('en-US').format(names)}.</>
          ) : null}
        </DialogDescription>
        {error && (
          <p role="alert" className="mt-3 text-sm text-text">
            {error}
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="outline" onClick={() => setTarget(null)} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void confirm()} disabled={busy}>
            {busy ? 'Rewinding…' : 'Rewind chat'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
  return { enabled, start, dialog, through: main?.through }
}
