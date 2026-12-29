import type { DocumentHistoryT, DocumentTarget, DocumentVersion } from '@talos-app/protocol'
import { useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { clockTime, formatBytes } from '../../lib/format.ts'
import { useHostWords } from '../../lib/hostWords.ts'
import { Button, Dialog, DialogContent, DialogTitle } from '../../ui/index.ts'

type Props = {
  target: DocumentTarget
  history: DocumentHistoryT
  readBase: () => Promise<string>
  onReload: (saved: boolean) => void
}

function label(v: DocumentVersion) {
  const replaced = new Date(v.time)
  const date = replaced.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: replaced.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
  })
  return `Replaced ${date}, ${clockTime(replaced.toISOString())} · ${formatBytes(v.size)}`
}

export function DocumentVersions({ target, history, readBase, onReload }: Props) {
  const files = useTalosClient().files
  const connected = useTalos((s) => s.connection === 'online' && s.presence.bridge_online)
  const { offline } = useHostWords()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<{ version: DocumentVersion; text: string }>()
  const [busy, setBusy] = useState(false)
  const [changed, setChanged] = useState(false)
  const [error, setError] = useState('')
  if (!history.versions.length || !files?.version || !files.edit) return null

  async function show(version: DocumentVersion) {
    if (!files?.version || busy) return
    setBusy(true)
    setError('')
    try {
      setPreview({ version, text: await files.version(target, version) })
    } catch {
      setError("Couldn't open that version. Try opening the file again.")
    } finally {
      setBusy(false)
    }
  }

  async function restore() {
    if (!preview || !files?.edit || busy) return
    setBusy(true)
    setError('')
    try {
      const base = await readBase()
      if (base !== history.base) return setChanged(true)
      await files.edit(target, base, preview.text)
      setOpen(false)
      onReload(true)
    } catch (e) {
      if (e instanceof TalosClientError && e.code === 'stale') setChanged(true)
      else setError("Couldn't save this version. Try again.")
    } finally {
      setBusy(false)
    }
  }

  function back() {
    if (busy) return
    setError('')
    setPreview(undefined)
    if (changed) {
      setOpen(false)
      onReload(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (busy) return
        if (!v) back()
        setOpen(v)
      }}
    >
      <Button variant="outline" onClick={() => setOpen(true)}>
        Older versions
      </Button>
      {open && (
        <DialogContent
          aria-describedby={undefined}
          className="flex max-h-[90dvh] w-[min(96vw,42rem)] flex-col gap-3 p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <DialogTitle>Older versions</DialogTitle>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                back()
                setOpen(false)
              }}
            >
              Close
            </Button>
          </div>
          <p className="truncate text-sm text-text-2">{target.path}</p>
          {!connected ? <p role="status">{offline}</p> : error ? <p role="alert">{error}</p> : null}
          {preview ? (
            <>
              <p className="text-sm">{label(preview.version)}</p>
              <pre className="min-h-0 overflow-auto whitespace-pre-wrap rounded-button bg-bg p-3 font-[inherit] [overflow-wrap:anywhere]">
                {preview.text}
              </pre>
              {changed ? (
                <>
                  <p role="alert">Your agent changed this file. Review the new version before you replace it.</p>
                  <Button onClick={back}>Show the new version</Button>
                </>
              ) : (
                <div className="flex flex-wrap justify-between gap-2">
                  <Button variant="outline" disabled={busy} onClick={back}>
                    Back
                  </Button>
                  <Button disabled={busy || !connected} onClick={() => void restore()}>
                    {busy ? 'Saving…' : 'Use this version'}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <>
              {busy && <p role="status">Opening…</p>}
              <div className="flex min-h-0 flex-col overflow-auto">
                {history.versions.map((v) => (
                  <Button
                    key={`${v.time}-${v.id}`}
                    variant="ghost"
                    className="justify-start"
                    disabled={busy || !connected}
                    onClick={() => void show(v)}
                  >
                    {label(v)}
                  </Button>
                ))}
              </div>
            </>
          )}
        </DialogContent>
      )}
    </Dialog>
  )
}
