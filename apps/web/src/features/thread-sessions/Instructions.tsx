// The thread's instructions (AGENTS.md in its own folder), in its settings. Shown for a thread with its own session, on a
// Mac that answers `agents_md.*` (agents-md/1). Claude Code loads AGENTS.md beside CLAUDE.md in thread sessions, so a save
// shapes the thread's next sessions. Loaded on Edit, not each time the sheet opens. A save goes over the file it was loaded
// from only: when the file changed meanwhile (the agent may edit its own instructions) the Mac refuses and the owner reloads.
// A change made outside Settings is shown as a diff against the last save from here, never refused.
// Unsaved words live in `useInstructionsDraft`, held by the page around the tabs: a closed tab unmounts this component.
import { AGENTS_MD_FEATURE, AGENTS_MD_WORDING, type ThreadT } from '@talos-app/protocol'
import { useEffect, useId, useRef, useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { type Failure, failure } from '../../lib/failure.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { Button, Textarea } from '../../ui/index.ts'
import { ShowDetails } from '../../ui/ShowDetails.tsx'

export const INSTRUCTIONS_TEXT = {
  title: 'Instructions',
  about: "What this thread's agent should always know. It reads this when it starts.",
  file: "AGENTS.md in this thread's folder.",
  edit: 'Edit instructions',
  none: 'No instructions yet. What you write here becomes this thread’s instructions.',
  noFolder: 'Pick a folder for this thread’s agent to give it its own instructions.',
  saved: 'Saved. This thread’s agent reads it next time it starts.',
  reload: 'Reload',
  save: 'Save instructions',
  close: 'Close',
  outside: 'Changed outside Settings since your last save here. Save to keep it as it is now.',
  kept: 'Your text is kept. The file on your Mac is now:',
  keptTooLarge: `Your text is kept. ${AGENTS_MD_WORDING.tooLarge} Once it is smaller, press Reload.`,
  viewDiff: 'See what changed',
  failed: "Your Mac didn't answer. Try again.",
} as const

type Loaded = { sha: string | null; text: string; outsideDiff?: string; crlf: boolean }

/** A textarea turns CRLF into LF, so a file written with CRLF gets it back on save instead of being rewritten whole. */
const withEndings = (text: string, crlf: boolean) => (crlf ? text.replace(/\r?\n/g, '\r\n') : text)
const shown = (text: string) => text.replace(/\r\n/g, '\n')

/** The open editor: the file as loaded (its sha is what a save is checked against), the owner's text, and what is going on. */
export function useInstructionsDraft() {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<({ tone: 'ok' | 'error'; stale?: boolean } & Failure) | null>(null)
  const [tooLarge, setTooLarge] = useState(false)
  const onScreen = useRef(false)
  const dirty = loaded !== null && draft !== shown(loaded.text)
  // As it is now, for a request that ends after more was typed.
  const unsaved = useRef(false)
  unsaved.current = dirty
  // A load or save that ends with the editor off screen closes it too, unless words are unsaved. How it went stays in the
  // note, except the one that points at the editor's own text.
  useEffect(() => {
    if (busy || onScreen.current || dirty) return
    setLoaded(null)
    setTooLarge(false)
    setNote((n) => (n?.text === INSTRUCTIONS_TEXT.kept ? null : n))
  }, [busy, dirty])
  return {
    loaded,
    setLoaded,
    draft,
    setDraft,
    dirty,
    busy,
    setBusy,
    note,
    setNote,
    tooLarge,
    setTooLarge,
    onScreen,
    unsaved,
  }
}
export type InstructionsDraft = ReturnType<typeof useInstructionsDraft>

/** `kept`: the draft of a page that can unmount this editor and show it again; without one the words go with the editor. */
export function Instructions({ thread, kept }: { thread: ThreadT; kept?: InstructionsDraft }) {
  const am = useTalosClient().agentsMd
  const on = useFeature(AGENTS_MD_FEATURE) !== 'off'
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const id = useId()
  const own = useInstructionsDraft()
  const { loaded, setLoaded, draft, setDraft, busy, setBusy, note, setNote, tooLarge, setTooLarge, onScreen, unsaved } =
    kept ?? own
  // Leaving with nothing unsaved closes the editor, so the next Edit loads the file as it is then (in the folder it is then).
  const leave = useRef(() => {})
  leave.current = () => {
    if (busy || unsaved.current) return
    setLoaded(null)
    setNote(null)
    setTooLarge(false)
  }
  useEffect(() => {
    onScreen.current = true
    return () => {
      onScreen.current = false
      leave.current()
    }
  }, [onScreen])
  if (!am || !on || thread.session !== 'dedicated') return null
  const hasFolder = typeof thread.session_opts?.cwd === 'string' && thread.session_opts.cwd !== ''

  const say = (e: unknown, stale = false) =>
    setNote({
      ...failure(e, e instanceof TalosClientError && e.message ? e.message : INSTRUCTIONS_TEXT.failed),
      tone: 'error',
      stale,
    })
  /** `keepDraft`: after a refused save, the owner's text stays, with the Mac's beside it unless that is too large to show. */
  const load = async (keepDraft = false) => {
    setBusy(true)
    setNote(null)
    try {
      const f = await am.read(thread.id)
      const dirty = keepDraft && unsaved.current
      setTooLarge(f.tooLarge && !dirty)
      // `stale` keeps Reload in reach: the words can be saved once the file on the Mac is small enough to load
      if (f.tooLarge && dirty) setNote({ text: INSTRUCTIONS_TEXT.keptTooLarge, tone: 'error', stale: true })
      else if (f.tooLarge) setLoaded(null)
      else {
        const text = f.text ?? ''
        setLoaded({
          sha: f.sha,
          text,
          crlf: text.includes('\r\n'),
          ...(f.outsideDiff ? { outsideDiff: f.outsideDiff } : {}),
        })
        if (dirty) setNote({ text: INSTRUCTIONS_TEXT.kept, tone: 'ok' })
        else setDraft(shown(text))
      }
    } catch (e) {
      say(e)
    } finally {
      setBusy(false)
    }
  }
  const save = async () => {
    if (!loaded) return
    setBusy(true)
    setNote(null)
    try {
      const f = await am.write(thread.id, withEndings(draft, loaded.crlf), loaded.sha)
      setLoaded({ sha: f.sha, text: f.text ?? draft, crlf: loaded.crlf })
      setNote({ text: INSTRUCTIONS_TEXT.saved, tone: 'ok' })
    } catch (e) {
      say(e, e instanceof TalosClientError && e.code === 'stale')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="mt-2 border-t border-line px-2 pt-2" aria-labelledby={`${id}-t`} data-testid="instructions">
      <h3 id={`${id}-t`} className="m-0 text-sm font-medium">
        {INSTRUCTIONS_TEXT.title}
      </h3>
      <p className="m-0 text-xs text-text-2">{INSTRUCTIONS_TEXT.about}</p>
      <div className="text-xs">
        <ShowDetails>{INSTRUCTIONS_TEXT.file}</ShowDetails>
      </div>
      {!hasFolder ? (
        <p className="m-0 pt-1 text-xs text-text-2" data-testid="instructions-no-folder">
          {INSTRUCTIONS_TEXT.noFolder}
        </p>
      ) : tooLarge ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <p className="m-0 text-xs text-text-2">{AGENTS_MD_WORDING.tooLarge}</p>
          <Button variant="ghost" disabled={!macOnline || busy} onClick={() => void load()}>
            {INSTRUCTIONS_TEXT.reload}
          </Button>
        </div>
      ) : !loaded ? (
        <div className="pt-1">
          <Button variant="ghost" disabled={!macOnline || busy} onClick={() => void load()}>
            {INSTRUCTIONS_TEXT.edit}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2 pt-1">
          {loaded.outsideDiff && (
            <div className="rounded-button border border-line p-2 text-xs" data-testid="instructions-outside">
              <p className="m-0">{INSTRUCTIONS_TEXT.outside}</p>
              <details>
                <summary className="min-h-11 cursor-pointer content-center">{INSTRUCTIONS_TEXT.viewDiff}</summary>
                <pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">
                  {loaded.outsideDiff}
                </pre>
              </details>
            </div>
          )}
          {note?.text === INSTRUCTIONS_TEXT.kept && draft !== shown(loaded.text) && (
            <pre
              className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-button border border-line p-2 font-mono text-xs"
              data-testid="instructions-mac-text"
            >
              {shown(loaded.text)}
            </pre>
          )}
          {loaded.sha === null && draft === '' && <p className="m-0 text-xs text-text-2">{INSTRUCTIONS_TEXT.none}</p>}
          <label htmlFor={`${id}-md`} className="sr-only">
            Instructions
          </label>
          <Textarea
            id={`${id}-md`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={12}
            spellCheck={false}
            className="font-mono text-sm"
            data-testid="instructions-text"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              // unchanged text can still be saved over a change made outside Settings, to keep it as the new baseline
              disabled={!macOnline || busy || (draft === shown(loaded.text) && !loaded.outsideDiff)}
              onClick={() => void save()}
              data-testid="instructions-save"
            >
              {INSTRUCTIONS_TEXT.save}
            </Button>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setLoaded(null)
                setNote(null)
              }}
            >
              {INSTRUCTIONS_TEXT.close}
            </Button>
          </div>
        </div>
      )}
      {note && (
        <p
          role={note.tone === 'error' ? 'alert' : 'status'}
          className={note.tone === 'error' ? 'm-0 pt-1 text-xs text-danger' : 'm-0 pt-1 text-xs text-text-2'}
          data-testid="instructions-note"
        >
          {note.text}{' '}
          {note.stale && (
            <Button variant="ghost" disabled={busy} onClick={() => void load(true)}>
              {INSTRUCTIONS_TEXT.reload}
            </Button>
          )}
        </p>
      )}
      {note?.why && (
        <div className="text-xs">
          <ShowDetails>{note.why}</ShowDetails>
        </div>
      )}
    </section>
  )
}
