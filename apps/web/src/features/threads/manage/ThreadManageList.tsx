// Edit mode for the thread list (sidebar and the phone Threads tab): drag or move to reorder, a gear per thread for its
// Overview page (settings tab), and the archived threads with Restore. Reorders save as one owner-signed config.patch on drop.

import { SUBTHREADS_FEATURE } from '@talos-app/protocol'
import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { TEXT_SIZE_PERCENT, useTextSize } from '../../../lib/theme.ts'
import { useFeature } from '../../../lib/v2Client.ts'
import { cn } from '../../../ui/cn.ts'
import { FailureNote } from '../../../ui/FailureNote.tsx'
import { IconSettings } from '../../../ui/icons.tsx'
import { ThreadIcon } from '../../../ui/ThreadIcon.tsx'
import { withArchiveToggled } from '../archiveTree.ts'
import { overviewPath } from '../overview/paths.ts'
import { PROJECTS_WORD, ThreadKinds } from '../projectGroups.tsx'
import { splitProjects } from '../splitProjects.ts'
import { ThreadName } from '../ThreadName.tsx'
import { ReorderList } from './ReorderList.tsx'
import { underBlocked, underChoices } from './UnderPicker.tsx'
import { reorderThreads, sortThreads, useThreadPatch } from './useThreadPatch.ts'

export function ThreadManageList({
  tone = 'surface',
  moveButtons,
  onOpen,
}: {
  tone?: 'surface' | 'chrome'
  moveButtons?: boolean
  /** Runs when a gear opens a thread's page (the phone menu closes itself). */
  onOpen?: () => void
}) {
  const nav = useNavigate()
  const { threads, macOnline, err, busy, apply } = useThreadPatch()
  const subthreads = useFeature(SUBTHREADS_FEATURE) === 'on'
  const { active, archived } = useMemo(() => {
    const s = sortThreads(threads)
    return {
      active: s.filter((t) => !t.archived && t.id !== 'inbox'),
      archived: s.filter((t) => t.archived),
    }
  }, [threads])
  const chrome = tone === 'chrome'
  // at a larger text size a name may take two lines, and the arrows and the gear drop below it; else it shrinks to a letter
  const bigText = TEXT_SIZE_PERCENT[useTextSize()] > 100
  const nameClass = cn('min-w-0 flex-1 text-sm', bigText ? 'line-clamp-2 break-words' : 'truncate')
  const gear = cn(
    'grid size-11 shrink-0 place-items-center rounded-button',
    chrome ? 'text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome' : 'text-text-2 hover:bg-surface-2',
  )
  return (
    <div data-testid="thread-manage" className="flex flex-col gap-1">
      {/* two lists: a thread is dragged among its own kind only. The words start at the names: handle, picture and gaps. */}
      <ThreadKinds {...splitProjects(active)} tone={tone} className="pl-[calc(3.5rem+28px)]">
        {(shown, kind) => (
          <ReorderList
            label={kind ? `${kind}, in order` : 'Threads, in order'}
            testId={kind === PROJECTS_WORD ? 'project-order' : 'thread-order'}
            tone={tone}
            moveButtons={moveButtons}
            stacked={bigText && moveButtons}
            disabled={!macOnline}
            items={shown.map((t) => ({ id: t.id, label: t.name, t }))}
            onCommit={(ids) => apply((latest) => reorderThreads(latest, ids))}
            // dropped ONTO another thread: it goes under it, the same parent_id patch as the Under picker (the Mac judges it again)
            nest={
              subthreads
                ? {
                    allowed: (id, onto) => {
                      const t = threads.find((x) => x.id === id)
                      return (
                        t !== undefined &&
                        !t.archived &&
                        t.kind !== 'system' &&
                        underBlocked(threads, t) === null &&
                        underChoices(threads, t).some((c) => c.id === onto)
                      )
                    },
                    commit: (id, onto) =>
                      apply((latest) => latest.map((x) => (x.id === id ? { ...x, parent_id: onto } : x))),
                    label: (held) => `Put ${held} under this`,
                  }
                : undefined
            }
            renderRow={({ t }) => (
              <>
                <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={28} framed />
                <ThreadName thread={t} className={cn(nameClass, chrome ? 'text-on-chrome' : 'text-text')} />
              </>
            )}
            renderEnd={({ t }) => (
              <button
                type="button"
                aria-label={`Settings for ${t.name}`}
                data-testid={`thread-edit-${t.id}`}
                onClick={() => {
                  onOpen?.()
                  nav(overviewPath(t.id, true))
                }}
                className={gear}
              >
                <IconSettings width={18} height={18} />
              </button>
            )}
          />
        )}
      </ThreadKinds>
      {!macOnline && (
        <p className={cn('m-0 px-2 text-xs', chrome ? 'text-on-chrome-2' : 'text-text-2')}>
          Changes need your Mac online.
        </p>
      )}
      {err && (
        <FailureNote
          said={err}
          className={cn('m-0 px-2 text-xs', chrome ? 'text-chrome-accent-text' : 'text-danger')}
          detailsClassName={cn('px-2', chrome && '[&_div]:text-on-chrome-2 [&_summary]:text-chrome-accent-text')}
        />
      )}
      {archived.length > 0 && (
        <div className="mt-2" data-testid="thread-archived">
          <p
            className={cn(
              'm-0 px-2 pb-1 text-xs font-semibold tracking-[var(--tracking-caps)] uppercase',
              chrome ? 'text-on-chrome-2' : 'text-text-2',
            )}
          >
            Archived
          </p>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {archived.map((t) => (
              <li key={t.id} className="flex min-h-11 items-center gap-2 pl-2">
                <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={24} framed className="opacity-70" />
                <ThreadName thread={t} className={cn(nameClass, chrome ? 'text-on-chrome-2' : 'text-text-2')} />
                <button
                  type="button"
                  disabled={!macOnline || busy}
                  onClick={() => void apply((latest) => withArchiveToggled(latest, t.id))}
                  className={cn(
                    'min-h-11 rounded-button px-3 text-sm font-semibold disabled:opacity-50',
                    chrome ? 'text-chrome-accent-text hover:bg-chrome-hover' : 'text-accent-text hover:bg-surface-2',
                  )}
                >
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
