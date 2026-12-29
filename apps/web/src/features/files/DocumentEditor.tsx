import {
  type DocumentHistoryT,
  type DocumentTarget,
  EDIT_MAX,
  EDIT_REFUSED,
  editableDocument,
  editableLineEndings,
  FILES_EDIT_FEATURE,
  sha256Hex,
  utf8,
} from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { type TalosClient, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { useHostWords } from '../../lib/hostWords.ts'
import { useStorage } from '../../lib/storageContext.tsx'
import { useFeature } from '../../lib/v2Client.ts'
import { Button, Dialog, DialogContent, DialogTitle } from '../../ui/index.ts'
import { Markdown } from '../threads/Markdown.tsx'
import { DocumentVersions } from './DocumentVersions.tsx'

type Part = {
  history?: DocumentHistoryT
  text: string
  size: number
  nextOffset: number | null
  sha256?: string
  readOnly?: boolean
}
type Draft = { text: string; base: string }
type Props = { target: DocumentTarget; part: Part; onReload: (saved: boolean) => void }

/** Keep the receipt in the viewer while the document reloads. */
export function useDocumentReload(path: string | undefined, reload: () => void) {
  const [saved, setSaved] = useState<string>()
  useEffect(() => {
    if (!saved) return
    const timer = setTimeout(() => setSaved(undefined), 4000)
    return () => clearTimeout(timer)
  }, [saved])
  return {
    notice:
      saved && saved === path ? (
        <p role="status" className="text-sm font-semibold">
          Saved.
        </p>
      ) : null,
    onReload(ok: boolean) {
      setSaved(ok ? path : undefined)
      reload()
    },
  }
}

async function whole(client: TalosClient, target: DocumentTarget, first?: Part): Promise<Draft> {
  async function read(offset: number): Promise<Part> {
    if ('root_id' in target && client.memory) return client.memory.read(target.root_id, target.path, offset)
    if ('thread_id' in target && client.files) {
      const r = await client.files.read(target.thread_id, target.path, offset)
      if (r.kind === 'text' && typeof r.text === 'string' && !r.truncated) return { ...r, text: r.text }
    }
    throw new TalosClientError('bad_frame')
  }
  const start = first ?? (await read(0))
  let { text, nextOffset } = start
  let remaining = 64
  while (nextOffset !== null) {
    if (--remaining < 0 || start.size > EDIT_MAX || nextOffset <= 0 || nextOffset > EDIT_MAX || text.length > EDIT_MAX)
      throw new TalosClientError('too_large')
    const part = await read(nextOffset)
    if (part.readOnly) throw new TalosClientError('bad_frame', EDIT_REFUSED)
    if (
      part.size !== start.size ||
      part.sha256 !== start.sha256 ||
      (part.nextOffset !== null && part.nextOffset <= nextOffset)
    )
      throw new TalosClientError('stale')
    text += part.text
    nextOffset = part.nextOffset
  }
  // Bind the save to the exact bytes shown, including a leading byte order mark and line endings.
  const bytes = utf8(text)
  const base = sha256Hex(bytes)
  if (
    bytes.length > EDIT_MAX ||
    bytes.length !== start.size ||
    text.includes('\0') ||
    (start.sha256 && start.sha256 !== base)
  )
    throw new TalosClientError('bad_frame')
  if (start.readOnly || !editableLineEndings(text)) throw new TalosClientError('bad_frame', EDIT_REFUSED)
  return { text, base }
}

export function EditDocument({ target, part, onReload }: Props) {
  const [open, setOpen] = useState(false)
  const feature = useFeature(FILES_EDIT_FEATURE)
  const server = useTalos((s) => s.relayFeatures.includes(FILES_EDIT_FEATURE))
  const device = useTalos((s) => (s.devicePinned ? s.deviceId : null))
  const client = useTalosClient()
  const edit = client.files?.edit
  if (
    !editableDocument(target.path) ||
    part.size > EDIT_MAX ||
    (!open && (!edit || !server || feature === 'off' || !device))
  )
    return null
  if (!open && (part.readOnly || (part.nextOffset === null && !editableLineEndings(part.text))))
    return <span className="ml-auto text-xs text-text-2">{EDIT_REFUSED}</span>
  const id = 'thread_id' in target ? target.thread_id : ''
  const draftKey = `document:${device}:${sha256Hex(JSON.stringify(target))}:${id}`
  return (
    <>
      <div className="ml-auto flex flex-wrap justify-end gap-2">
        {part.history && (
          <DocumentVersions
            key={draftKey}
            target={target}
            history={part.history}
            readBase={async () => (await whole(client, target, part)).base}
            onReload={onReload}
          />
        )}
        <Button variant="outline" onClick={() => setOpen(true)}>
          Edit
        </Button>
      </div>
      {open && (
        <Editor
          key={draftKey}
          draftKey={draftKey}
          target={target}
          part={part}
          onReload={onReload}
          close={() => setOpen(false)}
        />
      )}
    </>
  )
}

function Editor({ target, part, draftKey, onReload, close }: Props & { draftKey: string; close: () => void }) {
  const client = useTalosClient()
  const storage = useStorage()
  const connected = useTalos((s) => s.connection === 'online' && s.presence.bridge_online)
  const { offline } = useHostWords()
  const [draft, setDraft] = useState<Draft>()
  const [preview, setPreview] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [latest, setLatest] = useState<Draft>()
  const [taking, setTaking] = useState(false)
  const [showNew, setShowNew] = useState(false)
  const [busy, setBusy] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [draftFailed, setDraftFailed] = useState(false)
  const pending = useRef<Promise<boolean> | null>(null)
  const [error, setError] = useState('')
  const [restored, setRestored] = useState(false)
  const [initial] = useState({ part, target })
  const [ending, setEnding] = useState('\n')
  useEffect(() => {
    let live = true
    async function load() {
      const kept = await storage.get<Draft>('drafts', draftKey).catch(() => {
        if (live) setDraftFailed(true)
        return undefined
      })
      const value = kept ?? (await whole(client, initial.target, initial.part))
      if (live) {
        setEnding(value.text.match(/\r\n?|\n/)?.[0] ?? '\n')
        setDraft(value)
        setRestored(!!kept)
      }
    }
    void load().catch((e) => {
      if (live)
        setError(
          e instanceof TalosClientError && e.message === EDIT_REFUSED
            ? EDIT_REFUSED
            : "Couldn't open the whole file. Close it and try again.",
        )
    })
    return () => {
      live = false
    }
  }, [client, storage, draftKey, initial])

  async function storeDraft(value: Draft) {
    try {
      if (storage.putSync) return (await storage.putSync('drafts', draftKey, value)) !== false
      await storage.put('drafts', draftKey, value)
      return true
    } catch {
      return false
    }
  }
  function keep(value: Draft) {
    setDraft(value)
    setError('')
    const writing = storeDraft(value)
    pending.current = writing
    void writing.then((ok) => {
      if (pending.current === writing) setDraftFailed(!ok)
    })
  }
  function cancel() {
    if (busy) return
    if (taking) setTaking(false)
    else if (leaving) setLeaving(false)
    else if (draft && (conflict || sha256Hex(utf8(draft.text)) !== draft.base)) setLeaving(true)
    else if (pending.current || restored) void leave(true)
    else close()
  }
  // Leave a newer draft written by another tab alone.
  async function clearDraft() {
    const kept = await storage.get<Draft>('drafts', draftKey)
    if (draft && kept?.base === draft.base && kept.text === draft.text) await storage.del('drafts', draftKey)
  }
  async function leave(discard: boolean) {
    setBusy(true)
    try {
      const stored = await pending.current
      if (discard) await clearDraft()
      else if (stored === false && draft && !(await storeDraft(draft))) return
      close()
      if (discard) onReload(false)
    } catch {
      setError("Couldn't discard your changes. Your draft is still here.")
    } finally {
      setTaking(false)
      setLeaving(false)
      setBusy(false)
    }
  }
  function failure(e: unknown) {
    if (e instanceof TalosClientError && e.code === 'bad_frame') return setError(EDIT_REFUSED)
    setError(
      e instanceof TalosClientError && e.code === 'mac_offline'
        ? offline
        : e instanceof TalosClientError && e.code === 'too_large'
          ? 'This file is too long to save here.'
          : "Couldn't save. Your draft is still here. Try again.",
    )
  }
  async function showLatest() {
    setBusy(true)
    setError('')
    try {
      setLatest(latest ?? (await whole(client, target)))
      setPreview(false)
      setShowNew(true)
    } catch {
      setError("Couldn't open the new version. Your draft is still here.")
    } finally {
      setBusy(false)
    }
  }
  async function save(keepMine = false) {
    if (!draft || !client.files?.edit || busy || (conflict && !keepMine) || !connected) return
    setBusy(true)
    setError('')
    try {
      if (utf8(draft.text).length > EDIT_MAX) throw new TalosClientError('too_large')
      const base = keepMine ? (latest ?? (await whole(client, target))).base : draft.base
      await client.files.edit(target, base, draft.text)
      await pending.current
      try {
        await clearDraft()
      } catch {
        // The Mac saved it. A leftover draft still carries its original digest.
      }
      close()
      onReload(true)
    } catch (e) {
      if (e instanceof TalosClientError && e.code === 'stale') {
        if (keepMine) setError('The file changed again. Check the new version and try again.')
        setLatest(undefined)
        setShowNew(false)
        setConflict(true)
      } else failure(e)
    } finally {
      setBusy(false)
    }
  }
  const markdown = /\.(md|markdown|mdx)$/i.test(target.path)
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) cancel()
      }}
    >
      <DialogContent
        data-holds-work
        aria-describedby={undefined}
        className="flex h-[92dvh] w-[min(96vw,52rem)] flex-col gap-3 overflow-hidden p-3 sm:p-5"
      >
        <DialogTitle className="truncate">{target.path}</DialogTitle>
        <div className="flex flex-wrap items-center gap-1">
          {taking ? (
            <>
              <p className="w-full text-sm">Discard your draft and take the new version?</p>
              <Button variant="outline" disabled={busy} onClick={cancel}>
                Cancel
              </Button>
              <Button disabled={busy || !connected} onClick={() => void leave(true)}>
                Discard my draft
              </Button>
            </>
          ) : leaving ? (
            <>
              <Button disabled={busy} onClick={() => void leave(false)}>
                Keep my changes for later
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void leave(true)}>
                Discard my changes
              </Button>
            </>
          ) : (
            <>
              {markdown && !showNew && (
                <Button variant="outline" aria-pressed={preview} disabled={!draft} onClick={() => setPreview(!preview)}>
                  {preview ? 'Edit' : 'Preview'}
                </Button>
              )}
              <Button className="ml-auto" variant="ghost" onClick={cancel} disabled={busy}>
                Cancel
              </Button>
              <Button onClick={() => void save()} disabled={busy || !draft || !connected || conflict}>
                {busy && !conflict ? 'Saving…' : 'Save'}
              </Button>
            </>
          )}
        </div>
        {draftFailed && (
          <p role="alert" className="text-sm text-danger">
            Keep this page open until you have saved.
          </p>
        )}
        {!connected && !draftFailed ? (
          <p role="status" className="text-sm">
            {offline} Your draft stays on this device.
          </p>
        ) : error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : restored && !conflict && !draftFailed ? (
          <p role="status" className="text-sm text-text-2">
            Your draft is here.
          </p>
        ) : null}
        {conflict && !leaving && !taking && (
          <div className="flex flex-wrap gap-2 rounded-card bg-surface-2 p-3 text-sm">
            <p role="alert" className="w-full">
              Your agent changed this file while you were editing.
            </p>
            <Button
              variant="outline"
              disabled={busy || !connected}
              onClick={() => (showNew ? setShowNew(false) : void showLatest())}
            >
              {showNew ? 'Back to my draft' : 'Show the new version'}
            </Button>
            <Button variant="outline" disabled={busy || !connected} onClick={() => void save(true)}>
              Keep mine
            </Button>
            <Button variant="outline" disabled={busy || !connected} onClick={() => setTaking(true)}>
              Take the new version
            </Button>
          </div>
        )}
        {showNew ? (
          <section
            aria-label="New version"
            className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap font-[inherit] [overflow-wrap:anywhere]"
          >
            <h3 className="mb-3 text-sm font-semibold text-text-2">New version</h3>
            {latest?.text}
          </section>
        ) : draft ? (
          <>
            {preview && (
              <div className="min-h-0 flex-1 overflow-auto p-2">
                <Markdown text={draft.text} />
              </div>
            )}
            <textarea
              hidden={preview}
              aria-label="Your draft"
              className="min-h-0 w-full flex-1 resize-none rounded-button border border-line bg-bg p-3 text-base leading-relaxed text-text focus-visible:outline-2 focus-visible:outline-focus"
              value={ending === '\n' ? draft.text : draft.text.replaceAll(ending, '\n')}
              readOnly={busy || leaving || taking}
              onChange={(e) => {
                const text = e.currentTarget.value
                keep({ ...draft, text: ending === '\n' ? text : text.replaceAll('\n', ending) })
              }}
            />
          </>
        ) : (
          !error && <p role="status">Opening…</p>
        )}
        <p className="text-xs text-text-2">Your Mac keeps up to 20 versions for up to 90 days.</p>
      </DialogContent>
    </Dialog>
  )
}
