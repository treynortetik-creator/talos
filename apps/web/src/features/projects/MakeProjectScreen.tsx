// "Make it a project" for a thread that is there already: choose the folder, let the agent write the handover note (handover.ts), read and
// change it, then the Mac writes the note and moves the thread in one step. If the note can't be written, nothing moves.
import { HANDOVER_MAX, projectOf, type ThreadT } from '@talos-app/protocol'
import { useId, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import { useHoldUnsaved } from '../../lib/useHoldUnsaved.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button, Textarea } from '../../ui/index.ts'
import { Link } from '../../ui/link.tsx'
import { useNow } from '../cards/util.ts'
import { friendlyPatchError, useThreadPatch } from '../threads/manage/useThreadPatch.ts'
import { overviewPath } from '../threads/overview/paths.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { ComingFiles } from './ComingFiles.tsx'
import { isTicked, tooMuchToBring, useComingFiles } from './comingFiles.ts'
import {
  asProject,
  EMPTY_HANDOVER,
  handoverAsk,
  NOTE_LATE_MS,
  noteAfter,
  noteForFile,
  setHandover,
  shownNote,
  useCanBecomeProject,
  useHandovers,
  withNote,
} from './handover.ts'
import { useProjectPlace } from './ProjectFolder.tsx'
import { ProjectScreen } from './ProjectScreen.tsx'

export function MakeProjectScreen() {
  const { thread: id = '' } = useParams()
  const thread = useTalos((s) => s.threads.find((t) => t.id === id))
  const loaded = useTalos((s) => s.threads.length > 0)
  if (thread) return <MakeProject key={thread.id} thread={thread} />
  return (
    <p role="status" className="p-6 text-center text-text-2">
      {loaded ? (
        <>
          That thread is not here. <Link to="/threads">Threads</Link>
        </>
      ) : (
        'Loading…'
      )}
    </p>
  )
}

function MakeProject({ thread }: { thread: ThreadT }) {
  const nav = useNavigate()
  const client = useTalosClient()
  const agent = useAgentName()
  const noteId = useId()
  const page = useRef<HTMLDivElement>(null)
  const { macOnline, busy, err, setErr, apply } = useThreadPatch()
  const place = useProjectPlace(thread.name, busy, err, () => setErr(null))
  const can = useCanBecomeProject(thread)
  const draft = useHandovers((s) => s[thread.id])
  const written = useTalos((s) => (draft?.askedId ? noteAfter(s.messages[thread.id] ?? [], draft.askedId) : null))
  const now = useNow()
  const [asking, setAsking] = useState(false)
  const note = draft?.note ?? (written && shownNote(written))
  const file = noteForFile(note ?? '', written)
  const coming = useComingFiles(thread.id, written, agent)
  const picked = (coming ?? []).filter((f) => isTicked(f, draft?.ticks))
  const tooMuch = tooMuchToBring(picked)
  useHoldUnsaved(draft?.note !== undefined)

  const ask = async () => {
    setErr(null)
    setAsking(true)
    try {
      const { clientMsgId } = await client.sendMessage({
        threadId: thread.id,
        text: handoverAsk(thread.name),
        requireLive: true,
      })
      setHandover(thread.id, { askedId: clientMsgId, askedAt: Date.now() })
    } catch (e) {
      setErr(friendlyPatchError(e, 'threads'))
    }
    setAsking(false)
  }
  const move = async () => {
    const cwd = place.path
    if (!note?.trim() || cwd === null) return
    const ok = await apply(
      (latest) => asProject(latest, thread.id, cwd),
      {},
      {
        always: withNote(
          thread.id,
          file,
          picked.map((f) => f.pick),
        ),
      },
    )
    if (!ok) return
    const now = client.store.getState().threads.find((t) => t.id === thread.id)
    if (!projectOf(now)) return setErr('Another change reached your Mac first. Try again to make it a project.')
    setHandover(thread.id, null)
    nav(`/t/${encodeURIComponent(thread.id)}`, { replace: true })
  }

  const long = file.length > HANDOVER_MAX
  const why = projectOf(thread)
    ? 'This thread is a project already.'
    : can === undefined
      ? "This thread can't become a project."
      : can.why
  const stuck = why ?? (macOnline ? null : macWords('You can do this when your Mac is back.'))
  const ready = stuck === null && !busy && !asking && place.path !== null
  const waiting = note === null && draft?.askedId !== undefined
  const late = waiting && now - (draft?.askedAt ?? now) > NOTE_LATE_MS
  return (
    <ProjectScreen
      title="Make it a project"
      testId="make-project-screen"
      onBack={() => nav(overviewPath(thread.id, true))}
    >
      <div ref={page} className="flex flex-col gap-6">
        <p className="m-0 text-base">
          Your messages stay here, and {agent} starts fresh in the project’s folder with a note about where things
          stand.
        </p>
        {place.field}
        {note !== null ? (
          <div>
            <label htmlFor={noteId} className="block pb-2 text-base font-medium">
              The note
            </label>
            <Textarea
              id={noteId}
              value={note}
              rows={14}
              disabled={busy}
              aria-invalid={long || undefined}
              aria-describedby={`${noteId}-hint`}
              onChange={(e) => setHandover(thread.id, { ...draft, note: e.target.value })}
              className="text-base"
            />
            <p id={`${noteId}-hint`} className="m-0 pt-1 text-sm text-text-2">
              {long
                ? `It is too long. ${HANDOVER_MAX / 1000},000 characters fit.`
                : 'Change anything you like. It is saved in the project’s folder.'}
            </p>
          </div>
        ) : (
          waiting && (
            <p role="status" className="m-0 text-base text-text-2">
              {late
                ? `There is no note from ${agent} yet. You can ask once more.`
                : `${agent} is writing the note in the thread. You can leave this page and come back.`}
            </p>
          )
        )}
        {note !== null && (
          <ComingFiles
            files={coming}
            ticks={draft?.ticks}
            disabled={busy}
            onTick={(key, on) => {
              // a line below the list may go now: a shorter page, scrolled to its end, would slide the rows under the next click
              if (page.current) page.current.style.minHeight = `${page.current.offsetHeight}px`
              setErr(null)
              setHandover(thread.id, { ...draft, ticks: { ...draft?.ticks, [key]: on } })
            }}
          />
        )}
        <div className="flex flex-col gap-2">
          {note !== null ? (
            <Button
              disabled={!ready || long || note.trim() === '' || coming === null || tooMuch !== null}
              onClick={() => void move()}
              className="min-h-12 text-base"
            >
              {busy ? 'Moving…' : 'Make it a project'}
            </Button>
          ) : (
            <>
              {(!waiting || late) && (
                <Button disabled={!ready} onClick={() => void ask()} className="min-h-12 text-base">
                  {late ? `Ask ${agent} again` : `Let ${agent} write the note`}
                </Button>
              )}
              <Button
                variant="ghost"
                disabled={stuck !== null}
                onClick={() => setHandover(thread.id, { ...draft, note: EMPTY_HANDOVER })}
                className="text-base font-normal text-text-2"
              >
                Write it myself
              </Button>
            </>
          )}
          {stuck && (
            <p role="status" className="m-0 text-sm text-text-2">
              {stuck}
            </p>
          )}
          {err && <FailureNote said={err} className="m-0 text-sm text-danger" />}
        </div>
      </div>
    </ProjectScreen>
  )
}
