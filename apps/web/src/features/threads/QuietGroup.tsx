// Ported from t3code apps/web/src/components/sidebar/SidebarListMarkers.tsx, commit b5f6e1c8d40b9361d9fc890f48066ac1fd64b8f0, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// (SidebarSectionHeader: a muted label, the count and a chevron at the end of the list, closed at first.)
//
// The folded group of quiet threads (quietThreads.ts) under the sidebar's, the phone menu's and the Threads tab's list.
import type { ThreadT } from '@talos-app/protocol'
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
  children,
}: {
  groups: readonly ThreadGroup<ThreadT>[]
  /** The thread on screen: its row stays in view while the group is closed. */
  current?: string | undefined
  tone?: 'chrome' | 'surface'
  /** The folded sidebar: room for the count and the chevron only. */
  narrow?: boolean
  /** Draws the rows of the groups that show. */
  children: (shown: readonly ThreadGroup<ThreadT>[]) => ReactNode
}) {
  const open = useQuietOpen()
  const listId = useId()
  if (groups.length === 0) return null
  const count = groups.reduce((n, g) => n + 1 + g.subs.length, 0)
  const label = `${open ? 'Hide' : 'Show'} ${count} quiet thread${count === 1 ? '' : 's'}`
  const shown = open ? groups : groups.filter((g) => [g.thread, ...g.subs].some((t) => t.id === current))
  return (
    <div className="mt-2">
      <button
        type="button"
        data-testid="quiet-toggle"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={label}
        title={`${label}: nobody has used ${count === 1 ? 'it' : 'them'} for a week. A new message brings a thread back.`}
        onClick={() => setQuietOpen(!open)}
        className={cn(
          'flex min-h-11 w-full items-center gap-2 text-left text-sm',
          narrow ? 'justify-center gap-1 rounded-button' : tone === 'chrome' ? 'rounded-button px-3' : 'px-4',
          tone === 'chrome'
            ? 'text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome'
            : 'text-text-2 hover:bg-surface-2 hover:text-text',
        )}
      >
        {!narrow && <span className="min-w-0 flex-1 truncate">Quiet for a week</span>}
        <span className="shrink-0 font-mono text-xs tabular-nums">{count}</span>
        <IconChevron
          width={16}
          height={16}
          aria-hidden="true"
          className={cn(
            'shrink-0 transition-transform duration-[var(--dur-1)] ease-talos',
            open ? '-rotate-90' : 'rotate-90',
          )}
        />
      </button>
      <div id={listId}>{shown.length > 0 && children(shown)}</div>
    </div>
  )
}
