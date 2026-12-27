// "A new Mac wants to take over your agent", on every connected device, and "Your agent moved" on the others after a yes. Both are read from
// the relay when presence says something changed (`new_mac`), so a device that was closed meanwhile sees them when it opens.
import type { NewMacStatusT } from '@talos-app/protocol'
import { useCallback, useEffect, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { useStorage } from '../../lib/storageContext.tsx'
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/index.ts'
import { FourWords } from './FourWords.tsx'
import { newMacTrouble, OVER, readNewMac, sayNo, sayYes } from './newMac.ts'

const SEEN = 'talos-agent-moved-seen'
const seen = () => {
  try {
    return localStorage.getItem(SEEN)
  } catch {
    return null
  }
}
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const dayAndTime = (iso: string) =>
  new Date(iso).toLocaleString([], { weekday: 'long', hour: 'numeric', minute: '2-digit' })

export function NewMacAsk() {
  const stamp = useTalos((s) => s.presence.new_mac)
  const [status, setStatus] = useState<NewMacStatusT | null>(null)
  const [closed, setClosed] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(seen)
  useEffect(() => {
    if (stamp === undefined) return
    let live = true
    let again: ReturnType<typeof setTimeout> | undefined
    const read = () =>
      readNewMac().then(
        (s) => live && setStatus(s),
        () => {
          if (live) again = setTimeout(read, 5000) // the question waits ten minutes at most: a hiccup must not hide it
        },
      )
    void read()
    return () => {
      live = false
      clearTimeout(again)
    }
  }, [stamp])
  const asking = status?.asking ?? null
  const over = useOver(asking?.expires_at)
  if (asking && !over && closed !== asking.id)
    return <AskDialog key={asking.id} asking={asking} onClose={() => setClosed(asking.id)} />
  const moved = status?.moved
  if (!moved || dismissed === moved.at) return null
  return (
    <MovedDialog
      moved={moved}
      onClose={() => {
        try {
          localStorage.setItem(SEEN, moved.at)
        } catch {}
        setDismissed(moved.at)
      }}
    />
  )
}

/** True once `at` has passed. */
function useOver(at: string | undefined): boolean {
  const [over, setOver] = useState<string | null>(null)
  useEffect(() => {
    if (!at) return
    const t = setTimeout(() => setOver(at), Math.max(0, Date.parse(at) - Date.now()))
    return () => clearTimeout(t)
  }, [at])
  return at !== undefined && over === at
}

export function AskDialog({ asking, onClose }: { asking: NonNullable<NewMacStatusT['asking']>; onClose: () => void }) {
  const storage = useStorage()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { id, pubkey, words } = asking
  const answer = useCallback(
    async (send: () => Promise<unknown>) => {
      setBusy(true)
      setError(null)
      try {
        await send()
        onClose()
      } catch (e) {
        setError(newMacTrouble(e))
      } finally {
        setBusy(false)
      }
    },
    [onClose],
  )
  return (
    // a click beside it or Escape is no answer: only the buttons are
    <Dialog open>
      <DialogContent className="flex flex-col gap-4">
        <div>
          <DialogTitle className="m-0">A new Mac wants to take over your agent</DialogTitle>
          <DialogDescription className="m-0 mt-1">
            “{asking.name}”, asked at {time(asking.asked_at)}
          </DialogDescription>
        </div>
        {words && pubkey ? (
          <>
            <FourWords words={words} />
            <p className="m-0">Say yes only if the new Mac is in front of you and shows the same four words.</p>
            <p className="m-0 text-sm text-text-2">Your agent then stops on the old Mac at once.</p>
          </>
        ) : (
          <p className="m-0">
            Answer on your phone or in a browser that is connected to your agent. This window can't.
          </p>
        )}
        {error && (
          <p role="alert" className="m-0 text-danger">
            {error}
          </p>
        )}
        {words && pubkey && error !== OVER ? (
          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" disabled={busy} onClick={() => void answer(() => sayNo(id))}>
              No
            </Button>
            <Button
              className="flex-1"
              disabled={busy}
              onClick={() => void answer(() => sayYes(storage, { id, pubkey }))}
            >
              Yes
            </Button>
          </div>
        ) : (
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function MovedDialog({ moved, onClose }: { moved: NonNullable<NewMacStatusT['moved']>; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex flex-col gap-4">
        <div>
          <DialogTitle className="m-0">Your agent moved to “{moved.name}”</DialogTitle>
          <DialogDescription className="m-0 mt-1">
            {dayAndTime(moved.at)}, allowed {moved.here ? 'on this device' : `from “${moved.by}”`}
          </DialogDescription>
        </div>
        <p className="m-0">
          The old Mac is disconnected. Your phones and browsers stay connected. To remove one, open Settings, Account &
          devices, and press Remove next to it.
        </p>
        {!moved.here && (
          <p className="m-0 text-sm text-text-2">
            If that wasn't you, remove that device under Settings, Account & devices, and tell whoever runs your Talos
            server at once.
          </p>
        )}
        <Button onClick={onClose}>OK</Button>
      </DialogContent>
    </Dialog>
  )
}
