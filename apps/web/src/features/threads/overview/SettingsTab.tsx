// The Settings tab: the fields the thread sheet used to hold for an existing thread (name, color, icon, notifications, parent,
// its own agent, archive), the same components and the same save path (useThreadForm -> useThreadPatch -> config.patch).

import { LINKED_THREADS_FEATURE, otherAgent, projectOf, type ThreadT } from '@talos-app/protocol'
import { useId } from 'react'
import { useNavigate } from 'react-router'
import { useFeature } from '../../../lib/v2Client.ts'
import { IconFolder, IconOtherAgent, IconSearch } from '../../../ui/icons.tsx'
import { Button } from '../../../ui/index.ts'
import { ThreadOption } from '../../../ui/ThreadOption.tsx'
import { useAwaitingOwner } from '../../cards/useAwaitingOwner.ts'
import { THREAD_FILES_TITLE, threadFilesPath, useThreadFilesOn } from '../../files/threadFilesLink.ts'
import { useCanBecomeProject } from '../../projects/handover.ts'
import { OwnSession } from '../../thread-sessions/OwnSession.tsx'
import { useThreadAgent } from '../../thread-sessions/threadAgent.ts'
import { withArchiveToggled } from '../archiveTree.ts'
import { ColorField, IconField, NameField, NotifyField, UpdateMacNote } from '../manage/ThreadFields.tsx'
import { archiveNote, useArchivedCount, useThreadDeletes } from '../manage/threadLimit.ts'
import { UnderPicker } from '../manage/UnderPicker.tsx'
import type { ThreadForm } from '../manage/useThreadForm.ts'
import { PhonePermissions } from '../ThreadPermissions.tsx'
import { DeleteThread } from './DeleteThread.tsx'
import { SaveRow } from './OtherTabs.tsx'
import { makeProjectPath } from './paths.ts'

export function SettingsTab({ thread, form }: { thread: ThreadT; form: ThreadForm }) {
  const { threads, defaultThread, macOnline, busy, apply, rich, system } = form
  const live = threads.find((t) => t.id === thread.id) ?? thread
  const isDefault = defaultThread === thread.id
  const other = useThreadAgent(thread.id)
  const pendingCards = useAwaitingOwner(thread.id).length
  const deletes = useThreadDeletes()
  const counts = useArchivedCount()
  const activeCount = threads.filter((t) => !t.archived && t.id !== 'inbox').length
  const archiveBlocked = !live.archived && (isDefault || activeCount <= 1)
  const toggleArchive = () => apply((latest) => withArchiveToggled(latest, live.id))

  return (
    <div className="flex max-w-2xl flex-col gap-4" data-testid="thread-settings">
      <div className="flex flex-wrap gap-2">
        <SearchThisThread id={thread.id} />
        {!thread.archived && <ThreadFilesButton id={thread.id} />}
      </div>

      <PhonePermissions thread={live} />

      {other && (
        <div className="flex flex-col gap-1" data-testid="thread-who-answers">
          <span className="text-sm font-medium">Who answers</span>
          <span className="flex items-center gap-1.5 text-sm">
            <IconOtherAgent width={16} height={16} aria-hidden="true" />
            {other.name}
          </span>
          <span className="text-xs text-text-2">This can’t be changed. To ask someone else, start a new thread.</span>
        </div>
      )}

      <NotifyField form={form} />
      <NameField form={form} onEnter={() => void form.save()} />
      {rich ? (
        <>
          <ColorField form={form} />
          <IconField form={form} previewId={thread.id} />
        </>
      ) : (
        <UpdateMacNote form={form} />
      )}
      <SaveRow form={form} />

      {/* tasks from other threads and sub-threads are Claude's */}
      {!other && <LinkedThreadPicker thread={live} form={form} />}

      {/* Sub-threads: hidden unless this Mac takes them (subthreads/1); the Mac judges the rules again and its refusal shows */}
      {!other && !projectOf(live) && (
        <UnderPicker
          thread={live}
          threads={threads}
          locked={!macOnline || busy}
          save={
            (parent) =>
              parent
                ? apply((latest) => latest.map((t) => (t.id === live.id ? { ...t, parent_id: parent } : t)))
                : apply((latest) => latest, {}, { clearParent: new Set([live.id]) }) // sent as parent_id: null
          }
        />
      )}

      {/* Option C (docs/OPTION-C.md 9.2): hidden unless the owner allowed thread sessions and this thread may have one */}
      <OwnSession thread={live} />

      <MakeProject thread={live} />

      {!live.archived && pendingCards > 0 && (
        <p className="m-0 text-xs text-warn" data-testid="archive-cards-note">
          {pendingCards === 1 ? '1 card here still needs you.' : `${pendingCards} cards here still need you.`} They stay
          under the bell if you archive this thread.
        </p>
      )}
      {isDefault && !live.archived && (
        <p className="m-0 text-xs text-text-2">To archive the default thread, make another thread the default.</p>
      )}
      {!system && (
        <div className="flex flex-col items-start gap-0.5 border-t border-line pt-3">
          <Button
            variant="outline"
            disabled={!macOnline || busy || archiveBlocked}
            onClick={() => void toggleArchive()}
            title={archiveBlocked && isDefault ? 'Pick another default thread first' : undefined}
          >
            {live.archived ? 'Restore thread' : 'Archive thread'}
          </Button>
          <span className="text-xs text-text-2" data-testid="archive-only-note">
            {archiveNote(deletes, live.archived, counts)}
          </span>
          <DeleteThread thread={live} form={form} waitingCards={pendingCards} />
        </div>
      )}
    </div>
  )
}

/** For an agent's thread that may become a project; one that can't right now says why. */
function MakeProject({ thread }: { thread: ThreadT }) {
  const nav = useNavigate()
  const can = useCanBecomeProject(thread)
  if (!can) return null
  return (
    <div className="flex flex-col items-start gap-0.5 border-t border-line pt-3">
      <Button variant="outline" disabled={can.why !== null} onClick={() => nav(makeProjectPath(thread.id))}>
        <IconFolder width={18} height={18} aria-hidden="true" />
        Make it a project
      </Button>
      <span className="text-xs text-text-2">
        {can.why ?? 'Give it a folder of its own. Your messages stay; the agent starts fresh with a note.'}
      </span>
    </div>
  )
}

function LinkedThreadPicker({ thread, form }: { thread: ThreadT; form: ThreadForm }) {
  const id = useId()
  const feature = useFeature(LINKED_THREADS_FEATURE)
  if (feature === 'off' || thread.archived || thread.kind === 'system') return null
  const { threads, busy, apply } = form
  const choices = threads.filter(
    (t) => t.id !== thread.id && !t.archived && t.kind !== 'system' && otherAgent(t) === undefined,
  )
  const current = thread.handoff_to ?? ''
  const unavailable = current && !choices.some((t) => t.id === current)
  if (!choices.length && !unavailable) return null

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        Pass tasks to
      </label>
      <select
        id={id}
        aria-describedby={`${id}-hint`}
        className="min-h-11 rounded-button border border-line bg-surface px-2 text-sm text-text disabled:opacity-50"
        disabled={feature !== 'on' || busy}
        value={current}
        onChange={(e) => {
          const destination = e.target.value || null
          void apply((latest) => latest, {}, { always: new Map([[thread.id, { handoff_to: destination }]]) })
        }}
      >
        <option value="">No linked thread</option>
        {unavailable && (
          <option value={current} disabled>
            Linked thread is unavailable
          </option>
        )}
        {choices.map((t) => (
          <ThreadOption key={t.id} value={t.id}>
            {t.name}
          </ThreadOption>
        ))}
      </select>
      <p id={`${id}-hint`} className="m-0 text-xs text-text-2">
        This lets the agent share short tasks with the linked thread. Answers stay in that thread.
      </p>
    </div>
  )
}

/** The thread's own search lives here now that its header has no search icon. */
function SearchThisThread({ id }: { id: string }) {
  const nav = useNavigate()
  return (
    <Button variant="outline" className="self-start" onClick={() => nav(`/search?thread=${encodeURIComponent(id)}`)}>
      <IconSearch width={18} height={18} aria-hidden="true" />
      Search this thread
    </Button>
  )
}

/** The thread's folder on the Mac (Thread files), when the Mac shares thread folders. */
function ThreadFilesButton({ id }: { id: string }) {
  const nav = useNavigate()
  if (!useThreadFilesOn()) return null
  return (
    <Button variant="outline" onClick={() => nav(threadFilesPath(id))} data-testid="thread-files-open">
      {THREAD_FILES_TITLE}
    </Button>
  )
}
