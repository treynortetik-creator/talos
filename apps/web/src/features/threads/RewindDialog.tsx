import { type MessageT, REWIND_FEATURE } from '@talos-app/protocol'
import { useCallback, useState } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/dialog.tsx'
import { Button } from '../../ui/index.ts'
import { hasSdkSession, useBridgeRewind, useThreadSessionsController } from '../thread-sessions/store.ts'

/** "Rewind chat" of a thread: whether its messages offer it, how a row starts it (the same function on every render), and its question. */
export function useRewind(threadId: string) {
  const session = useThreadSessionsController()
  const workerStatus = useStore(session.store, (s) => s.status)
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  const bridgeRewind = useBridgeRewind()
  const relayRewind = useFeature(REWIND_FEATURE) === 'on'
  const enabled = relayRewind && bridgeRewind === 'on' && hasSdkSession(thread, workerStatus)
  const [target, setTarget] = useState<MessageT | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const start = useCallback((m: MessageT) => {
    setError('')
    setTarget(m)
  }, [])
  const confirm = async () => {
    if (!target || busy) return
    // the Mac may have changed while the question was open: an older one refuses the action and never answers
    if (bridgeRewind === 'old') return setError('Update Talos on your Mac to rewind this chat.')
    if (bridgeRewind === 'waiting')
      return setError('Talos is not connected to your Mac yet. Wait a moment, then try again.')
    setBusy(true)
    setError('')
    const result = await session.control(threadId, 'rewind', target.id)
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
        <DialogTitle>Rewind chat?</DialogTitle>
        <DialogDescription>
          The agent will pick up from this message. Later messages will stay here in grey. Any work the agent already
          did, including changes to files, stays as it is.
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
  return { enabled, start, dialog }
}
