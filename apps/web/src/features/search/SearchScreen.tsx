// `/search`: a debounced box, filters, hits with a match badge, "Building the index" notice,
// and, with the Mac offline, a substring search over the messages cached on this device.

import type { SearchFiltersT, SearchHitT } from '@talos-app/protocol'
import { MATCH_IN_LABEL } from '@talos-app/protocol'
import { type ReactNode, type SelectHTMLAttributes, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useNavigationType } from 'react-router'
import { SearchFallbackError, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { clockTime, dayLabel } from '../../lib/format.ts'
import { macWords } from '../../lib/hostWords.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { IconChevron, IconClose, IconSearch } from '../../ui/icons.tsx'
import { Button, Input } from '../../ui/index.ts'
import { searchBoxKeys } from '../../ui/keys.ts'
import { ThreadOption } from '../../ui/ThreadOption.tsx'
import { useAgentName } from '../threads/useThreads.ts'
import { HitRow } from './HitRow.tsx'
import {
  clearRecent,
  DEBOUNCE_MS,
  filtersFor,
  loadRecent,
  MIN_CHARS,
  plainHit,
  pushRecent,
  RANGE_LABEL,
  SEARCH_WORDS,
  searchCached,
  type TimeRange,
} from './logic.ts'
import { useSearchEntry } from './searchEntry.ts'
import { ThreadNames, useThreadsNamed } from './ThreadNames.tsx'

const PAGE_SIZE = 50

type CacheReason = SearchFallbackError['reason'] | 'mac_offline'
type NextPage =
  | { kind: 'remote'; cursor: string }
  | { kind: 'cached'; rows: SearchHitT[]; shown: number; reason: CacheReason }
type Status =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'done'; cached: CacheReason | null }
  | { kind: 'error'; message: string }

const pill =
  'min-h-11 shrink-0 rounded-pill border border-line bg-surface px-3 text-sm text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus'

/** A filter's drop-down, drawn by the app: WebKit paints its own white box in the dark look, and its list needs the scheme. */
function FilterSelect(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className="relative inline-flex max-w-[min(10rem,100%)] shrink-0">
      <select
        {...props}
        className={`${pill} w-full appearance-none truncate pr-8 dark:scheme-dark [[data-theme=dark]_&]:scheme-dark [[data-theme=light]_&]:scheme-light`}
      />
      <IconChevron
        width={14}
        height={14}
        className="pointer-events-none absolute inset-y-0 right-3 my-auto rotate-90 text-text-2"
      />
    </span>
  )
}

/** A later page can repeat a hit the owner already has; list each message once. */
const appendNew = (prev: SearchHitT[], next: SearchHitT[]): SearchHitT[] => {
  const have = new Set(prev.map((h) => h.message_id))
  return [...prev, ...next.filter((h) => !have.has(h.message_id))]
}

/** `more`: a later page whose ranking the Mac no longer holds (bad_query) cannot be paged on, so say the results changed. */
function errorText(e: unknown, more = false): string {
  if (e instanceof TalosClientError) {
    if (e.code === 'rate_limited') return 'Too many searches at once. Give it a few seconds.'
    if (e.code === 'search_unavailable') return e.message || 'Search is not ready on your Mac yet.'
    if (e.code === 'bad_query')
      return more
        ? 'Those results changed while you were reading. Search again.'
        : 'That search is not valid. Try different words.'
    if (e.code === 'sig_invalid' || e.code === 'device_not_pinned') return 'Your Mac has not confirmed this device yet.'
    if (e.message) return e.message
  }
  return 'Search failed. Try again.'
}

export function SearchScreen() {
  const location = useLocation()
  const navigation = useNavigationType()
  const [entry, setEntry] = useState(() => ({ location, mountKey: 0 }))
  if (location !== entry.location) {
    // Back and Forward reopen a saved entry. Links within search reuse the form.
    setEntry({ location, mountKey: navigation === 'POP' ? entry.mountKey + 1 : entry.mountKey })
  }
  return <SearchEntry key={entry.mountKey} />
}

function SearchEntry() {
  const client = useTalosClient()
  const nav = useNavigate()
  const agent = useAgentName()
  const feature = useFeature('search/1')
  const socketOnline = useTalos((s) => s.connection === 'online')
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const threads = useTalos((s) => s.threads)
  const [{ q: text, thread, from, hasFile, range, sort }, setFields] = useSearchEntry()
  const threadId = threads.length === 0 || threads.some((t) => t.id === thread) ? thread : ''
  const setText = (q: string) => setFields((fields) => ({ ...fields, q: q.slice(0, 200) }))
  const [hits, setHits] = useState<SearchHitT[]>([])
  const [nextPage, setNextPage] = useState<NextPage | null>(null)
  const [total, setTotal] = useState(0)
  const [totalIsEstimate, setTotalIsEstimate] = useState(false)
  const [index, setIndex] = useState<'ready' | 'indexing' | 'dirty'>('ready')
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [recent, setRecent] = useState<string[]>(() => loadRecent())
  const gen = useRef(0)
  // the filters of the search's first page: "Show more" reuses them, so `after` does not drift and the cursor stays valid
  const frozen = useRef<SearchFiltersT | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const q = text.trim()
  const ready = q.length >= MIN_CHARS
  // a filter asks for messages: names only without one
  const named = useThreadsNamed(threadId || from !== 'any' || hasFile || range !== 'any' ? '' : q)
  const fallback = !socketOnline ? 'socket_offline' : !macOnline || feature === 'needs_mac' ? 'mac_offline' : null

  useEffect(() => inputRef.current?.focus(), [])

  const run = useCallback(
    async (more: boolean) => {
      const mine = ++gen.current
      const filters =
        more && frozen.current ? frozen.current : filtersFor({ threadId, from, hasFile, range }, Date.now())
      if (!more) frozen.current = filters
      setStatus({ kind: 'loading' })
      if (!more) setHits([]) // a fresh query must not keep the previous query's rows (and count) while pending
      const showCached = (rows: SearchHitT[], reason: CacheReason, shown = PAGE_SIZE) => {
        setHits(rows.slice(0, shown))
        setNextPage(shown < rows.length ? { kind: 'cached', rows, shown, reason } : null)
        setTotal(rows.length)
        setTotalIsEstimate(false)
        setStatus({ kind: 'done', cached: reason })
        if (shown === PAGE_SIZE) setRecent(pushRecent(q))
      }
      const searchDevice = (reason: CacheReason) =>
        showCached(searchCached(client.store.getState().messages, q, filters, sort, Infinity), reason)
      try {
        if (more && nextPage?.kind === 'cached')
          return showCached(nextPage.rows, nextPage.reason, nextPage.shown + PAGE_SIZE)
        if (fallback) return searchDevice(fallback)
        if (!client.search) throw new TalosClientError('search_unavailable', 'Search is not available in this build.')
        const cursor = more && nextPage?.kind === 'remote' ? nextPage.cursor : null
        const r = await client.search.search({ q, filters, sort, cursor, limit: PAGE_SIZE })
        if (mine !== gen.current) return
        setHits((prev) => (more ? appendNew(prev, r.hits) : r.hits))
        setNextPage(r.nextCursor ? { kind: 'remote', cursor: r.nextCursor } : null)
        setTotal(r.totalEstimate)
        setTotalIsEstimate(true)
        setIndex(r.index)
        setStatus({ kind: 'done', cached: null })
        if (!more) setRecent(pushRecent(q))
      } catch (e) {
        if (mine !== gen.current) return
        if (e instanceof SearchFallbackError) return searchDevice(e.reason)
        if (e instanceof TalosClientError && e.code === 'mac_offline') return searchDevice('mac_offline')
        if (more && e instanceof TalosClientError && e.code === 'bad_query') setNextPage(null)
        // a failed next page keeps the rows and cursor already loaded, so Show more can be retried
        if (!more) setHits([])
        setStatus({ kind: 'error', message: errorText(e, more) })
      }
    },
    [client, fallback, from, hasFile, nextPage, q, range, sort, threadId],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: query, filters and connectivity start a fresh search; pagination alone only updates Show more
  useEffect(() => {
    setNextPage(null)
    if (!ready) {
      setHits([])
      setStatus({ kind: 'idle' })
      return
    }
    const t = setTimeout(() => void run(false), DEBOUNCE_MS)
    return () => {
      clearTimeout(t)
      gen.current++
    }
  }, [q, ready, threadId, from, hasFile, range, sort, fallback])

  const threadName = useMemo(() => new Map(threads.map((t) => [t.id, t.name])), [threads])

  return (
    <section
      className="mx-auto flex h-full min-h-0 w-full max-w-3xl flex-col"
      data-testid="search-screen"
      aria-label="Search"
    >
      <header className="flex flex-col gap-2 border-b border-line/60 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3">
        <div className="flex items-center gap-2">
          <Button variant="ghost" aria-label="Back" onClick={() => nav(-1)}>
            ←
          </Button>
          <div className="relative flex-1">
            <IconSearch
              width={18}
              height={18}
              aria-hidden="true"
              className="pointer-events-none absolute top-3.5 left-3 text-text-2"
            />
            <Input
              ref={inputRef}
              type="search"
              role="searchbox"
              aria-label="Search messages"
              placeholder="Search messages…"
              // no spelling suggestion: with one up, the first tap on a hit only takes it
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={searchBoxKeys({ value: text, onClear: () => setText('') })}
              maxLength={200}
              className="pr-11 pl-9 [&::-webkit-search-cancel-button]:hidden"
            />
            {text && (
              <button
                type="button"
                aria-label="Clear search"
                className="absolute top-0 right-0 inline-flex size-11 items-center justify-center text-text-2"
                onClick={() => {
                  setText('')
                  inputRef.current?.focus()
                }}
              >
                <IconClose width={18} height={18} />
              </button>
            )}
          </div>
        </div>
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would add a border and legend; this is a toolbar of filters */}
        <div
          className="-mx-4 -my-1 flex items-center gap-2 overflow-x-auto px-4 py-1"
          role="group"
          aria-label="Filters"
        >
          <FilterSelect
            aria-label="Thread"
            value={threadId}
            onChange={(e) => {
              const thread = e.target.value
              setFields((fields) => ({ ...fields, thread }))
            }}
          >
            <option value="">All threads</option>
            {threads.map((t) => (
              <ThreadOption key={t.id} value={t.id}>
                {t.name}
              </ThreadOption>
            ))}
          </FilterSelect>
          <FilterSelect
            aria-label="From"
            value={from}
            onChange={(e) => {
              const from = e.target.value as SearchFiltersT['from']
              setFields((fields) => ({ ...fields, from }))
            }}
          >
            <option value="any">Anyone</option>
            <option value="owner">You</option>
            <option value="agent">{agent}</option>
          </FilterSelect>
          <button
            type="button"
            aria-pressed={hasFile}
            onClick={() => setFields((fields) => ({ ...fields, hasFile: !fields.hasFile }))}
            className={`${pill} ${hasFile ? 'border-accent bg-accent/15 font-semibold' : ''}`}
          >
            Has file
          </button>
          <FilterSelect
            aria-label="Time"
            value={range}
            onChange={(e) => {
              const range = e.target.value as TimeRange
              setFields((fields) => ({ ...fields, range }))
            }}
          >
            {(Object.keys(RANGE_LABEL) as TimeRange[]).map((r) => (
              <option key={r} value={r}>
                {RANGE_LABEL[r]}
              </option>
            ))}
          </FilterSelect>
          <button
            type="button"
            className={`${pill} ml-auto`}
            aria-label={`Sorted by ${sort === 'relevance' ? 'best match' : 'newest'}. Switch.`}
            onClick={() => setFields((f) => ({ ...f, sort: f.sort === 'relevance' ? 'newest' : 'relevance' }))}
          >
            {sort === 'relevance' ? 'Best match ⇅' : 'Newest ⇅'}
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="search-results">
        <ThreadNames key={q} named={named} word={q} />
        <SearchNotice
          status={status}
          offline={fallback !== null}
          macOnline={macOnline}
          catchingUp={feature === 'needs_mac'}
          indexing={index !== 'ready'}
        />
        {status.kind === 'error' && (
          <p role="alert" className="m-0 px-4 py-6 text-text-2">
            {status.message}
          </p>
        )}
        {status.kind === 'idle' && named.length === 0 && (
          <div className="px-4 py-4">
            <p className="m-0 text-sm text-text-2">
              Type at least {MIN_CHARS} letters. {SEARCH_WORDS} Put "quotes" around a phrase and a - before a word to
              leave it out.
            </p>
            {recent.length > 0 && (
              <div className="mt-4 flex flex-col gap-1" data-testid="search-recent">
                <div className="flex items-center justify-between">
                  <h2 className="m-0 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
                    Recent
                  </h2>
                  <button
                    type="button"
                    className="min-h-11 px-2 text-sm text-text-2"
                    onClick={() => {
                      clearRecent()
                      setRecent([])
                    }}
                  >
                    Clear
                  </button>
                </div>
                {recent.map((r) => (
                  <button
                    key={r}
                    type="button"
                    className="min-h-11 rounded-button px-2 text-left text-sm hover:bg-surface"
                    onClick={() => setText(r)}
                  >
                    {r}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {status.kind === 'loading' && hits.length === 0 && (
          <p role="status" className="m-0 px-4 py-6 text-text-2">
            Searching…
          </p>
        )}
        {status.kind === 'done' && hits.length === 0 && named.length === 0 && (
          <div role="status" className="m-0 px-4 py-6 text-text-2" data-testid="search-empty">
            <p className="m-0 [overflow-wrap:anywhere]">Nothing found for “{q}”.</p>
            <p className="m-0 mt-1 text-sm" data-testid="search-empty-hint">
              Try fewer words, or set the filters back to All threads and Any time
            </p>
          </div>
        )}
        {hits.length > 0 && (
          <>
            <p className="m-0 px-4 pt-3 text-xs text-text-2" role="status">
              {totalIsEstimate && total >= 1000
                ? 'Over 1,000 matches'
                : `${total} ${total === 1 ? 'match' : 'matches'}`}
            </p>
            <ul className="m-0 list-none p-0">
              {hits.map((h) => (
                <li key={`${h.message_id}`}>
                  <HitRow
                    threadTitle
                    title={`# ${threadName.get(h.thread_id) ?? h.thread_id} · ${hitAuthor(h, agent)} · ${dayLabel(h.created_at)} ${clockTime(h.created_at)}`}
                    {...plainHit(h)}
                    badge={
                      h.via === 'share' && h.match_in === 'text' ? 'in shared content' : MATCH_IN_LABEL[h.match_in]
                    }
                    {...(h.attachment?.name ? { file: h.attachment.name } : {})}
                    onOpen={() => nav(`/t/${h.thread_id}?m=${h.message_id}`)}
                  />
                </li>
              ))}
            </ul>
            {nextPage && (
              <div className="flex justify-center py-3">
                <Button variant="outline" onClick={() => void run(true)} disabled={status.kind === 'loading'}>
                  Show more
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}

function hitAuthor(hit: SearchHitT, agent: string): string {
  if (hit.heartbeat) return 'Heartbeat'
  if (hit.via === 'share') return 'Shared'
  if (hit.author === 'owner') return 'You'
  if (hit.author === 'agent') return agent
  if (hit.author === 'hook') return 'Integration'
  if (hit.author === 'app') return 'App'
  return 'System'
}

function SearchNotice({
  status,
  offline,
  macOnline,
  catchingUp,
  indexing,
}: {
  status: Status
  offline: boolean
  macOnline: boolean
  catchingUp: boolean
  indexing: boolean
}) {
  if (status.kind !== 'done') {
    return offline ? <Note>Needs your Mac for full search. Messages on this device can still be searched.</Note> : null
  }
  switch (status.cached) {
    case 'timeout':
      return <Note>Your Mac didn't answer in time, so these are only from this device.</Note>
    case 'socket_offline':
      return <Note>You're offline. Showing matches from messages on this device.</Note>
    case 'mac_offline':
      return (
        <Note>
          {!macOnline && macWords('Your Mac is offline. ')}
          {macOnline && catchingUp && 'Your Mac is catching up. '}
          Showing matches from messages on this device.
        </Note>
      )
    case null:
      return indexing ? (
        <Note testid="search-indexing">Building the search index on your Mac… some results may be missing.</Note>
      ) : null
  }
}

function Note({ children, testid }: { children: ReactNode; testid?: string }) {
  return (
    <p
      role="status"
      data-testid={testid}
      className="m-0 border-b border-line/60 bg-surface px-4 py-2 text-sm text-text-2"
    >
      {children}
    </p>
  )
}
