// Search inside the thread list (the sidebar and the phone menu): the row with the magnifier, + and the pencil turns into a
// search box, and the results take the place of the threads until Escape on an empty box or the cross puts the list back (Escape with text clears it first, ui/keys.ts).
import type { SearchHitT } from '@talos-app/protocol'
import { type ReactNode, type RefObject, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { clockTime, dayLabel } from '../../lib/format.ts'
import { cn } from '../../ui/cn.ts'
import { IconClose, IconPencil, IconSearch } from '../../ui/icons.tsx'
import { ESCAPE_BOX, searchBoxKeys } from '../../ui/keys.ts'
import { Link } from '../../ui/link.tsx'
import { type ListSearchRun, type ParkedListSearch, useParkListSearch } from '../search/listSearch.ts'
import { MIN_CHARS, pushRecent, segments } from '../search/logic.ts'
import { RecentSearches } from '../search/RecentSearches.tsx'
import { ThreadNames, useThreadsNamed } from '../search/ThreadNames.tsx'
import { useSearchHits } from '../search/useSearchHits.ts'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { threadAgentOf } from '../thread-sessions/threadAgent.ts'
import { NewThread } from './ThreadSettings.tsx'
import { useAgentName } from './useThreads.ts'

export type ThreadSearch = {
  searching: boolean
  query: string
  setQuery: (q: string) => void
  submit: RefObject<(() => void) | null>
  /** Opens the box; with a parked search, on its results. */
  start: (parked?: ParkedListSearch) => void
  /** Keeps the search for Back, before a hit is opened. */
  park: () => void
  /** Puts the thread list back. */
  stop: () => void
  /** The owner ended the search: Back does not reopen it, on any entry it was parked in. */
  close: () => void
}

export function useThreadSearch(): ThreadSearch {
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState('')
  const submit = useRef<(() => void) | null>(null)
  const run = useRef<ListSearchRun>({ ended: false })
  const parkHere = useParkListSearch()
  // stable: an effect that lists them (the sidebar folding) must not rerun on every keystroke
  const start = useCallback((parked?: ParkedListSearch) => {
    run.current = parked?.run ?? { ended: false }
    setSearching(true)
    setQuery(parked?.query ?? '')
  }, [])
  const park = () => parkHere({ query, run: run.current })
  const stop = useCallback(() => {
    // what a hit parked is no longer this box's to end
    run.current = { ended: false }
    setSearching(false)
    setQuery('')
  }, [])
  const close = useCallback(() => {
    run.current.ended = true
    stop()
  }, [stop])
  return { searching, query, setQuery, submit, start, park, stop, close }
}

const tool =
  'grid min-h-11 min-w-[min(2.75rem,44px)] place-items-center rounded-button text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome'

/** The bell, search, new and edit on one line; while searching, the bell, the box and its cross instead. */
export function ThreadTools({
  bell,
  search,
  editing,
  onEditing,
}: {
  /** The bell, first on the line: it stays while searching. */
  bell?: ReactNode
  search: ThreadSearch
  editing: boolean
  onEditing: (v: boolean) => void
}) {
  // closing the box removes it from under the focus: the magnifier that opened it takes the focus back
  const magnifier = useRef<HTMLButtonElement>(null)
  const wasSearching = useRef(false)
  useEffect(() => {
    if (wasSearching.current && !search.searching) magnifier.current?.focus()
    wasSearching.current = search.searching
  }, [search.searching])
  if (search.searching)
    return (
      <div className="flex items-center gap-1">
        {bell}
        <label className="relative min-w-0 flex-1">
          <IconSearch
            width={16}
            height={16}
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-on-chrome-2"
          />
          <input
            type="search"
            aria-label="Search all threads"
            placeholder="Search all threads"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            // the owner just pressed the magnifier to type: the box takes focus as it appears
            // biome-ignore lint/a11y/noAutofocus: see above
            autoFocus
            maxLength={200}
            value={search.query}
            onChange={(e) => search.setQuery(e.target.value)}
            {...ESCAPE_BOX}
            onKeyDown={searchBoxKeys({
              value: search.query,
              onClear: () => search.setQuery(''),
              onClose: search.close,
              onEnter: () => search.submit.current?.(),
            })}
            className="min-h-11 w-full appearance-none rounded-button border border-chrome-line bg-transparent pr-2 pl-9 [&::-webkit-search-cancel-button]:hidden text-sm text-on-chrome placeholder:text-on-chrome-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
          />
        </label>
        <button
          type="button"
          aria-label="Close search"
          {...ESCAPE_BOX}
          onKeyDown={searchBoxKeys({ value: '', onClose: search.close, onClear: search.close })}
          onClick={search.close}
          className={tool}
        >
          <IconClose width={18} height={18} />
        </button>
      </div>
    )
  return (
    <div className="flex items-center justify-end gap-0.5">
      {bell}
      <button
        ref={magnifier}
        type="button"
        aria-label="Search threads"
        title="Search all threads"
        data-testid="search-threads"
        onClick={() => {
          search.start()
        }}
        className={tool}
      >
        <IconSearch width={18} height={18} />
      </button>
      <NewThread compact tone="chrome" />
      <button
        type="button"
        aria-pressed={editing}
        aria-label={editing ? 'Done managing threads' : 'Manage threads'}
        title={editing ? 'Done' : 'Reorder, rename, icons and colors'}
        data-testid="edit-threads"
        onClick={() => onEditing(!editing)}
        className={cn(
          'grid min-h-11 min-w-[min(2.75rem,44px)] place-items-center rounded-button px-2 text-sm',
          editing
            ? 'font-semibold text-chrome-accent-text hover:bg-chrome-hover'
            : 'text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome',
        )}
      >
        {editing ? 'Done' : <IconPencil width={18} height={18} />}
      </button>
    </div>
  )
}

/** The threads by name and the hits for what was typed, in the place of the thread list. `onPick` runs when one is opened, or
 *  the full search; `onHit` runs before it, for a thread or a hit only. */
export function ThreadSearchResults({
  search,
  onHit,
  onPick,
}: {
  search: ThreadSearch
  onHit?: () => void
  onPick: () => void
}) {
  const { query } = search
  const { state, submit, hold } = useSearchHits(query)
  useImperativeHandle(
    search.submit,
    () => () => {
      pushRecent(query)
      submit()
    },
    [query, submit],
  )
  const pick = () => {
    pushRecent(query)
    onHit?.()
    onPick()
  }
  const named = useThreadsNamed(query)
  const nav = useNavigate()
  const agent = useAgentName()
  const names = useTalos((s) => s.threads)
  const workers = useWorkersStatus()
  const who = (h: SearchHitT) =>
    h.heartbeat
      ? 'Heartbeat'
      : h.via === 'share'
        ? 'Shared'
        : h.author === 'owner'
          ? 'You'
          : h.author === 'agent'
            ? (threadAgentOf(
                names.find((t) => t.id === h.thread_id),
                workers,
              )?.name ?? agent)
            : 'Talos'
  const note = (text: string, role: 'status' | 'alert' = 'status') => (
    <p role={role} className="m-0 px-2 py-2 text-xs text-on-chrome-2 [overflow-wrap:anywhere]">
      {text}
    </p>
  )
  return (
    <section
      aria-label="Search results"
      onPointerDown={hold}
      data-testid="thread-search-results"
      className="flex flex-col gap-1 pt-1"
      {...ESCAPE_BOX}
      onKeyDown={searchBoxKeys({ value: '', onClose: search.close, onClear: search.close })}
    >
      {!query.trim() && <RecentSearches chrome onPick={search.setQuery} />}
      <ThreadNames key={query} named={named} word={query.trim()} chrome onOpen={pick} />
      {state.kind === 'idle' &&
        named.length === 0 &&
        note(`Type at least ${MIN_CHARS} letters. Esc puts the thread list back.`)}
      {state.kind === 'loading' && note('Searching…')}
      {state.kind === 'error' && note(state.message, 'alert')}
      {state.kind === 'done' &&
        state.hits.length === 0 &&
        named.length === 0 &&
        note(`Nothing found for “${query.trim()}”.`)}
      {state.kind === 'done' && state.hits.length > 0 && (
        <>
          <p
            role="status"
            className="m-0 px-2 pt-1 text-xs font-semibold tracking-[var(--tracking-caps)] text-on-chrome-2 uppercase"
          >
            {!state.offline && state.total >= 1000
              ? 'Over 1,000 results'
              : `${state.total} ${state.total === 1 ? 'result' : 'results'}`}
            {state.offline ? ' · on this device' : ''}
          </p>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {state.hits.map((h) => (
              <li key={h.message_id}>
                <button
                  type="button"
                  data-mask
                  data-testid="hit-row"
                  onClick={() => {
                    pick()
                    nav(`/t/${h.thread_id}?m=${h.message_id}`)
                  }}
                  // a button lines its children up at the start, each as wide as its words: stretched, they wrap in the list
                  className="flex min-h-11 w-full flex-col items-stretch gap-0.5 rounded-button px-3 py-2 text-left text-on-chrome hover:bg-chrome-hover"
                >
                  <span className="text-xs font-semibold [overflow-wrap:anywhere]">
                    {names.find((t) => t.id === h.thread_id)?.name ?? h.thread_id} · {who(h)} · {dayLabel(h.created_at)}{' '}
                    {clockTime(h.created_at)}
                  </span>
                  <span className="text-sm text-on-chrome-2 [overflow-wrap:anywhere]">
                    {segments(h.snippet, h.marks).map((s, i) =>
                      s.mark ? (
                        // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reordered
                        <mark key={i} className="rounded-sm bg-accent/25 px-0.5 text-on-chrome">
                          {s.text}
                        </mark>
                      ) : (
                        // biome-ignore lint/suspicious/noArrayIndexKey: segments are positional and never reordered
                        <span key={i}>{s.text}</span>
                      ),
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {/* one page of results only: the full search has the filters and the rest */}
          <Link
            to={`/search?q=${encodeURIComponent(query.trim())}`}
            onClick={() => {
              pushRecent(query)
              onPick()
            }}
            className="flex min-h-11 items-center rounded-button px-3 text-sm text-on-chrome-2 underline hover:bg-chrome-hover hover:text-on-chrome"
          >
            See all results
          </Link>
        </>
      )}
    </section>
  )
}
