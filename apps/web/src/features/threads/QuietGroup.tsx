// Ported from t3code apps/web/src/components/sidebar/SidebarListMarkers.tsx, commit b5f6e1c8d40b9361d9fc890f48066ac1fd64b8f0, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (SidebarSectionHeader: the count and a chevron at the end of the list, closed at first.)
//
// The sleeping threads: a moon and their number (the owner, 2026-12-24); a tap opens the list under it.
// The folded group of quiet threads (quietThreads.ts) under the sidebar's, the phone menu's and the Threads tab's list.
import type { ThreadT } from '@talos-app/protocol'
import { Moon } from 'lucide-react'
import { type ReactNode, useId } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconChevron } from '../../ui/icons.tsx'
import { setQuietOpen, useQuietOpen } from './quietThreads.ts'
import type { ThreadGroup } from './subThreads.ts'

export function QuietGroup({
  groups,
  current,
  tone = 'chrome',
  narrow = false,
  beside,
  children,
}: {
  groups: readonly ThreadGroup<ThreadT>[]
  /** The thread on screen: its row stays in view while the group is closed. */
  current?: string | undefined
  tone?: 'chrome' | 'surface'
  /** The folded sidebar: room for the moon and the count only. */
  narrow?: boolean
  /** Stands in the moon's line, after it; alone when no thread is quiet. */
  beside?: ReactNode
  /** Draws the rows of the groups that show. */
  children: (shown: readonly ThreadGroup<ThreadT>[]) => ReactNode
}) {
  const open = useQuietOpen()
  const listId = useId()
  if (groups.length === 0) return beside ?? null
  const count = groups.reduce((n, g) => n + 1 + g.subs.length, 0)
  const label = `${open ? 'Hide' : 'Show'} ${count} quiet thread${count === 1 ? '' : 's'}`
  const shown = open ? groups : groups.filter((g) => [g.thread, ...g.subs].some((t) => t.id === current))
  const chrome = tone === 'chrome'
  return (
    <div className={cn('mt-1', !chrome && 'px-2', beside && 'flex flex-wrap items-center gap-x-1')}>
      <button
        type="button"
        data-testid="quiet-toggle"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={label}
        title={`${label}. A new message brings a thread back.`}
        onClick={() => setQuietOpen(!open)}
        className={cn(
          'flex min-h-11 items-center rounded-button',
          narrow ? 'w-full flex-col justify-center gap-0.5' : 'gap-2 px-3',
          chrome
            ? 'text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome'
            : 'text-text-2 hover:bg-surface-2 hover:text-text',
          open && (chrome ? 'bg-chrome-hover text-on-chrome' : 'bg-surface-2 text-text'),
        )}
      >
        <Moon
          size={beside ? 18 : 20}
          strokeWidth={beside ? 1.8 : 1.75}
          aria-hidden="true"
          className={cn('shrink-0', beside && 'ml-[3px]')}
        />
        <span className="shrink-0 font-mono text-xs tabular-nums">{count}</span>
        {!narrow && (
          <IconChevron
            width={14}
            height={14}
            aria-hidden="true"
            className={cn(
              'shrink-0 transition-transform duration-[var(--dur-1)] ease-talos',
              open ? '-rotate-90' : 'rotate-90',
            )}
          />
        )}
      </button>
      {beside}
      <div
        id={listId}
        className={cn(
          beside && 'w-full',
          open && !narrow && 'mt-1 rounded-card border p-1',
          chrome ? 'border-chrome-line' : 'border-line',
        )}
      >
        {shown.length > 0 && children(shown)}
      </div>
    </div>
  )
}
