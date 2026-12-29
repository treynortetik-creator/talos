// The signed /share page. It opens from the Android/Chromium share sheet (through the
// service worker), from the bookmarklet, or from a `?url=&title=&text=` link. The shared material sits read-only in a
// "Shared content" box; the owner types a note ("What should {agent} do?") and picks a thread. [Send] signs a `message`
// whose `text` is the note ONLY and whose `share_content` is the material, so the shared words can never pass as the
// owner's instruction.

import { newId, SHARE_FEATURE, type ShareContentT } from '@talos-app/protocol'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { hostFrom } from '../../lib/hostWords.ts'
import { macSpellCheck } from '../../lib/native/macSpellCheck.ts'
import { getPlatform } from '../../lib/platform.ts'
import { uploadWithStallLimit } from '../../lib/uploadStall.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Button, Textarea } from '../../ui/index.ts'
import { ThreadOption } from '../../ui/ThreadOption.tsx'
import { uploadFailureNote } from '../composer/uploadError.ts'
import { useAgentName, useVisibleThreads } from '../threads/useThreads.ts'
import { buildShareFrame, materialFromParams, normalizeMaterial, type SharedMaterial } from './material.ts'
import { SharedContentBox } from './SharedContentBox.tsx'
import { idbPendingStore, type PendingStore, startPendingSweep } from './shareTarget.ts'

type Loaded = { state: 'loading' } | { state: 'ready'; material: SharedMaterial; expired: boolean }

/** In place of the form when the server has sharing off: why, and how to get the material across anyway. */
function CannotSend({ content, hasFiles }: { content: ShareContentT; hasFiles: boolean }) {
  const [copied, setCopied] = useState<boolean | null>(null)
  const text = [content.title, content.url, content.text].filter(Boolean).join('\n')
  return (
    <>
      <p role="status" data-testid="share-off" className="m-0 text-text-2">
        Sharing isn't turned on for this server, so this can't be sent.
        {text && ' Copy the text and paste it into a thread instead.'}
        {hasFiles && ' To send the files, attach them in a thread.'}
      </p>
      {copied === false && (
        <p role="alert" className="m-0 text-danger">
          Couldn't copy that. Select the text above and copy it yourself.
        </p>
      )}
      {text && (
        <Button variant="outline" onClick={() => void getPlatform().clipboard.write(text).then(setCopied)}>
          {copied ? 'Copied' : 'Copy the text'}
        </Button>
      )}
    </>
  )
}

export function ShareScreen({ store }: { store?: PendingStore } = {}) {
  const [params] = useSearchParams()
  const client = useTalosClient()
  const noteId = useId()
  const shareOn = useFeature(SHARE_FEATURE) === 'on'
  // Until the server has answered, what it supports is not known: the form stays and Send waits. The answer outlives a
  // dropped connection, so this asks for the first `ready`, not for being online now.
  const answered = useTalos((s) => (s.readySeq ?? 0) > 0)
  const shareOff = !shareOn && answered
  const nav = useNavigate()
  const agent = useAgentName()
  const threads = useVisibleThreads()
  const defaultThread = useTalos((s) => s.config?.default_thread ?? 'general')
  const pendingStore = useMemo(() => store ?? idbPendingStore(), [store])
  const pendingId = params.get('pending')
  const retry = params.has('retry')
  const fromQuery = useMemo(() => materialFromParams(params), [params])

  const [loaded, setLoaded] = useState<Loaded>(
    pendingId ? { state: 'loading' } : { state: 'ready', material: fromQuery, expired: false },
  )
  // The id of the last try. Sent again unchanged after a lost answer, it is the same message (the Mac runs it once). A new
  // share, note or thread since that try needs a new id: the relay answers a known id with a plain ack and drops the rest.
  const lastTry = useRef<{ share: Loaded; note: string; thread: string; id: string } | null>(null)
  const [note, setNote] = useState('')
  const [thread, setThread] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => startPendingSweep(pendingStore), [pendingStore])

  useEffect(() => {
    if (!pendingId) {
      setLoaded({ state: 'ready', material: fromQuery, expired: false })
      return
    }
    let live = true
    pendingStore
      .get(pendingId)
      .then((p) => {
        if (!live) return
        if (!p) return setLoaded({ state: 'ready', material: fromQuery, expired: true })
        const { id: _id, at: _at, ...rest } = p
        setLoaded({ state: 'ready', material: { ...fromQuery, ...rest }, expired: false })
      })
      .catch(() => live && setLoaded({ state: 'ready', material: fromQuery, expired: true }))
    return () => {
      live = false
    }
  }, [pendingId, pendingStore, fromQuery])

  if (loaded.state === 'loading') return <section className="p-6 text-text-2">Loading…</section>
  const { material, expired } = loaded
  const norm = normalizeMaterial(material)
  const target =
    thread ?? (threads.some((t) => t.id === defaultThread) ? defaultThread : (threads[0]?.id ?? defaultThread))

  const send = async () => {
    setBusy(true)
    setError(null)
    const words = note.trim()
    const last = lastTry.current
    const same = last !== null && last.share === loaded && last.note === words && last.thread === target
    const clientMsgId = same ? last.id : newId('m')
    lastTry.current = { share: loaded, note: words, thread: target, id: clientMsgId }
    let uploading = false
    try {
      if (!client.sendOwnerFrame) throw new TalosClientError('internal', 'This app cannot send shares yet.')
      const attachments = []
      uploading = true
      for (const f of material.files) attachments.push(await uploadWithStallLimit(client, f.blob, { name: f.name }))
      uploading = false
      await client.sendOwnerFrame(
        buildShareFrame({
          threadId: target,
          note: words,
          content: norm.content,
          attachments,
          clientMsgId,
        }),
      )
      if (pendingId) await pendingStore.delete(pendingId).catch(() => {})
      nav(`/t/${target}`, { replace: true })
    } catch (e) {
      // the relay's own reason when it refused a file (no room, a limit): trying again at once would not help then; a failed
      // send is not an upload failure, so only an upload's failure is put in those words
      const why = uploading ? uploadFailureNote(e, hostFrom(client.store.getState().presence.features)) : undefined
      if (e instanceof TalosClientError) setError(e.message)
      else if (why) setError(`${why.replace(/\.$/, '')}. Your shared content is still here.`)
      else setError("Couldn't send that. Your shared content is still here; try again.")
      setBusy(false)
    }
  }

  return (
    <section
      data-testid="share-screen"
      className="mx-auto flex h-full min-h-0 w-full max-w-xl flex-col gap-4 overflow-y-auto p-4 sm:p-6"
    >
      <h1 className="m-0 font-display text-2xl font-semibold">Share to {agent}</h1>
      {retry && (
        <p role="status" className="m-0 rounded-card border border-line bg-surface-2 p-3 text-sm">
          That share didn't make it through. Share it again from the other app, or use the link in Settings to share
          from this page.
        </p>
      )}
      {expired && (
        <p role="status" className="m-0 rounded-card border border-line bg-surface-2 p-3 text-sm">
          That shared item has expired (shares are kept for 24 hours). Share it again.
        </p>
      )}
      {norm.empty && (expired || retry) ? null : norm.empty ? (
        <div className="flex flex-col gap-2 text-text-2">
          <p className="m-0">Nothing to send yet.</p>
          <p className="m-0 text-sm">
            Use Share in another app and pick Talos (Android and desktop Chrome), or use the bookmarklet or the iPhone
            Shortcut from Settings → Privacy &amp; sharing → Share from other apps.
          </p>
        </div>
      ) : (
        <>
          <SharedContentBox content={norm.content} files={material.files} />
          {norm.notes.map((n) => (
            <p key={n} role="status" className="m-0 text-sm text-text-2">
              {n}
            </p>
          ))}
          {shareOff ? (
            <CannotSend content={norm.content} hasFiles={material.files.length > 0} />
          ) : (
            <>
              <div className="flex flex-col gap-1 text-sm font-medium">
                <label htmlFor={noteId}>What should {agent} do?</label>
                <Textarea
                  id={noteId}
                  spellCheck={macSpellCheck()}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Summarize it, file it, reply…"
                />
              </div>
              <label className="flex flex-col gap-1 text-sm font-medium">
                Send to
                <select
                  value={target}
                  onChange={(e) => setThread(e.target.value)}
                  className="min-h-11 rounded-button border border-line bg-surface px-3 text-md text-text"
                >
                  {threads.map((t) => (
                    <ThreadOption key={t.id} value={t.id}>
                      {t.name}
                    </ThreadOption>
                  ))}
                </select>
              </label>
              {error && (
                <p role="alert" className="m-0 text-danger">
                  {error}
                </p>
              )}
              <Button onClick={() => void send()} disabled={busy || !shareOn}>
                {busy ? 'Sending…' : shareOn ? 'Send' : 'Connecting…'}
              </Button>
            </>
          )}
        </>
      )}
    </section>
  )
}
