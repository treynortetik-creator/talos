// The list of results in one thread (the phone's find bar, "See all results"): a full-screen panel laid over the thread, with a real X. The thread
// stays mounted underneath, so closing puts you back exactly where you were reading. A hit opens its message in context
// (the app's one jump-to-message, `/t/:id?m=`); "Search all threads" widens the same query. Words match SearchScreen's.
import { MATCH_IN_LABEL } from '@talos-app/protocol'
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { clockTime, dayLabel } from '../../lib/format.ts'
import { macWords } from '../../lib/hostWords.ts'
import { opensHere } from '../../lib/threadOpens.ts'
import { IconBack, IconChevron, IconClose, IconSearch } from '../../ui/icons.tsx'
import { reactEscapeIntent, searchBoxKeys } from '../../ui/keys.ts'
import { attachSwipeClose } from '../../ui/swipeClose.ts'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { SentFiles, SentMatches } from '../files/SentFiles.tsx'
import { DATE_LABEL, type KeptFilters, KIND_CHIPS, keptWords, NOTHING_KEPT, TYPE_CHIPS } from '../files/sentLogic.ts'
import { threadFilesPath, useThreadFilesOn } from '../files/threadFilesLink.ts'
import { useAnswererName, useAnswererNames } from '../thread-sessions/threadAgent.ts'
import { HitRow } from './HitRow.tsx'
import { hitAuthor, MIN_CHARS, plainHit, SEARCH_WORDS, threadsNamed } from './logic.ts'
import { Marked } from './Marked.tsx'
import { useSearchHits } from './useSearchHits.ts'

const note = 'm-0 px-4 py-6 text-text-2'

const line = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round' } as const

/** Matching thread names, this many at a time. */
const THREADS_PAGE = 20

const TAB_KEY = 'talos.phone-search.tab'
const TABS = ['Files', 'Conversation'] as const
type Tab = (typeof TABS)[number]

function lastTab(): Tab {
  try {
    return localStorage.getItem(TAB_KEY) === 'Conversation' ? 'Conversation' : 'Files'
  } catch {
    return 'Files'
  }
}

// Words parked in a history entry outlive a sign-out (history survives a reload). Each entry carries who parked it; signing
// out forgets the mark, so older words are never brought back.
const WHO_KEY = 'talos.phone-search.who'
export function searchOwner(): string {
  try {
    const had = localStorage.getItem(WHO_KEY)
    if (had) return had
    const made = Math.random().toString(36).slice(2)
    localStorage.setItem(WHO_KEY, made)
    return made
  } catch {
    return ''
  }
}

/** Sign-out: the next person on this device starts on the first tab, with no words from before. */
export function forgetSearchTab(): void {
  try {
    localStorage.removeItem(TAB_KEY)
    localStorage.removeItem(WHO_KEY)
  } catch {
    // nothing stored
  }
}

/** What the panel keeps in its history entry when a hit is opened, so browser Back reopens it as it was. */
export type ThreadSearchMemo = { q: string; all: boolean; who?: string; kept?: KeptFilters }

export function threadSearchMemo(state: unknown): ThreadSearchMemo | null {
  const m = (state as { threadSearch?: Partial<ThreadSearchMemo> } | null)?.threadSearch
  if (!m || typeof m.q !== 'string') return null
  return { q: m.q && m.who === searchOwner() ? m.q.slice(0, 200) : '', all: m.all === true, kept: keptFrom(m.kept) }
}

/** A history entry's filters, each taken only if it is one the app has. */
function keptFrom(k: Partial<KeptFilters> | undefined): KeptFilters {
  return {
    kind: KIND_CHIPS.find((c) => c.id === k?.kind)?.id ?? 'all',
    type: TYPE_CHIPS.find((c) => c.id === k?.type)?.id ?? 'all',
    range: k?.range && Object.hasOwn(DATE_LABEL, k.range) ? k.range : 'any',
    from: k?.from === 'owner' || k?.from === 'agent' ? k.from : 'any',
  }
}

/** With nothing typed: the two tabs and the one that is open. */
function SearchTabs({
  tab,
  onPick,
  threadId,
  folderOn,
  kept,
  onFilters,
  children,
}: {
  tab: Tab
  onPick: (t: Tab) => void
  threadId: string
  folderOn: boolean
  kept: KeptFilters
  onFilters: (f: KeptFilters) => void
  children: ReactNode
}) {
  const id = useId()
  const panelId = `${id}panel`
  const onArrow = (e: KeyboardEvent<HTMLButtonElement>, at: number) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const to = (at + (e.key === 'ArrowLeft' ? TABS.length - 1 : 1)) % TABS.length
    onPick(TABS[to] as Tab)
    ;(e.currentTarget.parentElement?.children[to] as HTMLElement | undefined)?.focus()
  }
  return (
    <>
      <div role="tablist" aria-label="Search in" className="flex shrink-0 gap-4 border-b border-line/60 px-4">
        {TABS.map((t, at) => (
          <button
            key={t}
            id={`${id}${t}`}
            type="button"
            role="tab"
            aria-selected={tab === t}
            aria-controls={panelId}
            tabIndex={tab === t ? 0 : -1}
            onKeyDown={(e) => onArrow(e, at)}
            onClick={() => onPick(t)}
            className={`min-h-11 min-w-11 border-b-2 font-semibold ${tab === t ? 'border-accent text-text' : 'border-transparent text-text-2'}`}
          >
            {t}
          </button>
        ))}
      </div>
      {tab === 'Files' ? (
        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={`${id}Files`}
          className="flex min-h-0 flex-1 flex-col px-3 pb-[env(safe-area-inset-bottom)]"
        >
          {folderOn && (
            <Link
              to={threadFilesPath(threadId)}
              className="flex min-h-11 shrink-0 items-center gap-3 px-2 font-semibold"
            >
              <svg width={20} height={20} viewBox="0 0 24 24" {...line} aria-hidden="true">
                <path d="M3 6h6l2 2h10v11H3z" />
              </svg>
              <span className="min-w-0 flex-1">This thread's folder</span>
              <IconChevron width={18} height={18} className="shrink-0 text-text-2" />
            </Link>
          )}
          <SentFiles layout="list" here={threadId} kept={kept} onFilters={onFilters} />
        </div>
      ) : (
        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={`${id}Conversation`}
          className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]"
        >
          {children}
        </div>
      )}
    </>
  )
}

/** The panel's top row: close, the box, and clear once something is typed. */
function SearchBox({
  inputRef,
  label,
  text,
  setText,
  onKeyDown,
  onClose,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  label: string
  text: string
  setText: (v: string) => void
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void
  onClose: () => void
}) {
  return (
    <header className="flex shrink-0 items-center gap-1 border-b border-line/60 px-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] pb-2">
      <button
        type="button"
        aria-label="Close search"
        data-testid="thread-search-close"
        onClick={onClose}
        className="grid size-11 shrink-0 place-items-center rounded-pill text-text hover:bg-surface"
      >
        <IconBack width={20} height={20} />
      </button>
      <div className="relative min-w-0 flex-1">
        <IconSearch
          width={18}
          height={18}
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-2"
        />
        <input
          ref={inputRef}
          type="search"
          aria-label={label}
          placeholder="Search"
          // no spelling suggestion: with one up, the first tap on a hit only takes it
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          maxLength={200}
          enterKeyHint="search"
          className="min-h-11 w-full appearance-none rounded-pill border border-line bg-surface pr-11 pl-10 text-base text-text [&::-webkit-search-cancel-button]:hidden focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus"
        />
        {text && (
          <button
            type="button"
            aria-label="Clear search"
            // the box keeps the focus, and with it the phone's keyboard
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setText('')
              inputRef.current?.focus()
            }}
            className="absolute top-1/2 right-0 grid size-11 -translate-y-1/2 place-items-center rounded-pill text-text-2"
          >
            <IconClose width={18} height={18} />
          </button>
        )}
      </div>
    </header>
  )
}

/** Threads whose name holds the word, a page at a time (keyed by the word, so a new one starts at one page). */
function NamedThreads({
  named,
  word,
  onOpen,
}: {
  named: ReadonlyArray<{ id: string; name: string } & Pick<Parameters<typeof ThreadIcon>[0], 'icon' | 'color'>>
  word: string
  /** False: a tap already went through, so this one must not open anything. */
  onOpen: () => boolean
}) {
  const [rows, setRows] = useState(THREADS_PAGE)
  return (
    <section aria-label="Threads" className="px-4">
      <h2 className="m-0 pt-4 text-sm font-semibold text-text-2">Threads</h2>
      {named.slice(0, rows).map((t) => (
        <Link
          key={t.id}
          to={`/t/${t.id}`}
          onClick={(e) => {
            if (!onOpen()) e.preventDefault()
            else opensHere(`/t/${t.id}`)(e)
          }}
          className="flex min-h-14 items-center gap-3"
        >
          <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={44} />
          <span data-mask className="min-w-0 [overflow-wrap:anywhere]">
            <Marked text={t.name} word={word} />
          </span>
        </Link>
      ))}
      {named.length > rows && (
        <button
          type="button"
          className="min-h-11 text-accent-text underline"
          onClick={() => setRows(rows + THREADS_PAGE)}
        >
          Show more
        </button>
      )}
    </section>
  )
}

/** Says what the Files group is narrowed to, and drops it. */
function KeptLine({ words, onRemove }: { words: string[]; onRemove: () => void }) {
  return (
    <div
      data-testid="thread-search-kept"
      className="flex items-center justify-between gap-2 px-4 pt-2 text-sm text-text-2"
    >
      <span className="min-w-0">Files filtered: {words.join(', ')}</span>
      <button type="button" className="min-h-11 shrink-0 text-accent-text underline" onClick={onRemove}>
        Remove filters
      </button>
    </div>
  )
}

export function ThreadSearchPanel({
  threadId,
  onClose,
  tools,
  onFind,
}: {
  threadId: string
  onClose: () => void
  /** What the Conversation tab holds (the turns of the chat). */
  tools?: ReactNode
  /** Shows a tapped result in the chat underneath, in the find bar. False: that message cannot be shown there. */
  onFind?: (words: string, messageId: string) => boolean
}) {
  const nav = useNavigate()
  const agent = useAnswererName(threadId)
  const answerer = useAnswererNames()
  const threads = useTalos((s) => s.threads)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const location = useLocation()
  const [memo] = useState(() => threadSearchMemo(location.state))
  const [text, setText] = useState(memo?.q ?? '')
  const [tab, setTab] = useState(lastTab)
  const pick = (t: Tab) => {
    setTab(t)
    try {
      localStorage.setItem(TAB_KEY, t)
    } catch {
      // private window: the choice just doesn't last
    }
  }
  const folderOn = useThreadFilesOn()
  // the word "Show all" was tapped for: a new word starts at three again
  const [shownAll, setShownAll] = useState('')
  const [all, setAll] = useState(memo?.all ?? false)
  // what the Files tab is narrowed to, so a typed name is narrowed the same way
  const [kept, setKept] = useState(memo?.kept ?? NOTHING_KEPT)
  const { state, submit, hold } = useSearchHits(text, {
    threadId: all ? '' : threadId,
    limit: 50,
    ...(all ? {} : { first: 3 }), // the rows above "Show all"
  })
  const inputRef = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const swipeClose = useEffectEvent(onClose)
  useEffect(() => {
    if (panel.current) return attachSwipeClose(panel.current, null, 'right', swipeClose)
  }, [])
  const listRef = useRef<HTMLDivElement>(null)
  const q = text.trim()

  useEffect(() => inputRef.current?.focus(), [])

  // Escape is this panel's and goes no further: in the box it clears the text first and closes on an empty box (ui/keys.ts);
  // on a hit row it closes. A held, modified or input-method Esc closes nothing. Arrow keys walk between the box and the hits.
  const boxKeys = searchBoxKeys({ value: text, onClear: () => setText(''), onClose, onEnter: submit })
  const onKeyDown = (e: KeyboardEvent) => {
    // a held Enter, or the one that ends an input method's composition, presses no row, link or button
    if (e.key === 'Enter' && (e.repeat || e.nativeEvent.isComposing || e.keyCode === 229)) return e.preventDefault()
    if (e.key === 'Escape') {
      // the box's own handler (on the input, below) has acted on its Esc and stopped it; what arrives here came from a row
      const intent = reactEscapeIntent(e, '')
      if (intent === 'ignore') return
      e.preventDefault()
      e.stopPropagation()
      if (intent === 'close') onClose()
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const rows = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-testid="hit-row"]') ?? [])
    const at = rows.indexOf(document.activeElement as HTMLElement)
    if (document.activeElement === inputRef.current) {
      if (e.key === 'ArrowDown' && rows[0]) {
        e.preventDefault()
        rows[0].focus()
      }
      return
    }
    if (at < 0) return
    e.preventDefault()
    if (e.key === 'ArrowUp' && at === 0) inputRef.current?.focus()
    else rows[Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus()
  }

  const nameOf = (id: string) => threads.find((t) => t.id === id)?.name ?? id

  // the panel is local state: park the query in this entry before leaving, so Back finds it again
  // once per entry: a second tap before the redraw must not add another step
  const left = useRef<string | null>(null)
  const park = () => {
    if (left.current === location.key) return false
    left.current = location.key
    const threadSearch: ThreadSearchMemo = { q: text, all, who: searchOwner(), kept }
    nav(location, { replace: true, state: { ...(location.state as object | null), threadSearch } })
    return true
  }
  const set = keptWords(kept, agent)
  const named = threadsNamed(threads, q).filter((t) => t.id !== threadId)

  let statusText = ''
  if (state.kind === 'loading') statusText = 'Searching…'
  else if (state.kind === 'done') {
    const count =
      state.hits.length === 0
        ? `Nothing found for “${q}”.`
        : !state.offline && state.total >= 1000 // offline the count is exact: every cached match was counted
          ? 'Over 1,000 matches'
          : `${state.total} ${state.total === 1 ? 'match' : 'matches'}`
    statusText = state.offline
      ? `${count} ${
          state.reason === 'timeout'
            ? "Your Mac didn't answer in time."
            : macOnline && state.reason !== 'socket_offline'
              ? 'Your Mac is catching up.'
              : macWords('Your Mac is offline.')
        } Showing matches from messages on this device.`
      : count
  }

  return (
    <div
      ref={panel}
      role="dialog"
      aria-modal="true"
      aria-label="Search this thread"
      data-testid="thread-search"
      data-no-capture
      onKeyDown={onKeyDown}
      className="absolute inset-0 z-40 flex min-h-0 flex-col bg-bg text-text"
    >
      <SearchBox
        inputRef={inputRef}
        label={all ? 'Search all threads' : 'Search this thread'}
        text={text}
        setText={setText}
        onKeyDown={boxKeys}
        onClose={onClose}
      />
      {!q && (
        <SearchTabs tab={tab} onPick={pick} threadId={threadId} folderOn={folderOn} kept={kept} onFilters={setKept}>
          {tools}
        </SearchTabs>
      )}
      {q && (
        <>
          {all && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 px-4 text-sm text-text-2">
              <span className="min-w-0 truncate">In all threads</span>
              <button
                type="button"
                onClick={() => setAll((v) => !v)}
                className="min-h-11 shrink-0 rounded-pill px-2 font-semibold text-text underline"
              >
                Search only this thread
              </button>
            </div>
          )}
          <div
            ref={listRef}
            onPointerDown={hold}
            className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]"
            data-testid="thread-search-results"
          >
            {!all && <h2 className="m-0 px-4 pt-4 text-sm font-semibold text-text-2">In this chat</h2>}
            {/* ONE live region, always mounted: only its words change. A status node inserted along with its text is often not read. */}
            <p
              role="status"
              data-testid="thread-search-status"
              className={`m-0 px-4 text-text-2 [overflow-wrap:anywhere] empty:sr-only ${state.kind === 'done' && state.hits.length > 0 ? 'pt-3 text-xs' : 'pt-6'}`}
            >
              {statusText}
            </p>
            {state.kind === 'idle' && (
              <p className={`${note} text-sm`}>
                Type at least {MIN_CHARS} letters. {SEARCH_WORDS}
              </p>
            )}
            {state.kind === 'error' && (
              <p role="alert" className={note}>
                {state.message}
              </p>
            )}
            {state.kind === 'done' && state.indexing && (
              <p className="m-0 px-4 pt-1 text-sm text-text-2" data-testid="thread-search-indexing">
                Building the search index on your Mac… some results may be missing.
              </p>
            )}
            {state.kind === 'done' && state.hits.length === 0 && (
              <p className="m-0 px-4 pt-1 pb-6 text-sm text-text-2" data-testid="thread-search-empty">
                {all ? 'Try fewer words.' : 'Try fewer words, or search all threads below.'}
              </p>
            )}
            {state.kind === 'done' && state.hits.length > 0 && (
              <ul className="m-0 list-none p-0">
                {(all || shownAll === q ? state.hits : state.hits.slice(0, 3)).map((h) => (
                  <li key={h.message_id}>
                    <HitRow
                      threadTitle={all}
                      under
                      title={`${all ? `# ${nameOf(h.thread_id)} · ` : ''}${hitAuthor(h, answerer(h.thread_id))} · ${dayLabel(h.created_at)} ${clockTime(h.created_at)}`}
                      {...plainHit(h)}
                      badge={
                        h.via === 'share' && h.match_in === 'text' ? 'in shared content' : MATCH_IN_LABEL[h.match_in]
                      }
                      {...(h.attachment?.name ? { file: h.attachment.name } : {})}
                      onOpen={() => {
                        const drawn = h.match_in === 'text' || h.match_in === 'card'
                        if (drawn && h.thread_id === threadId && onFind?.(q, h.message_id)) return
                        if (park()) nav(`/t/${h.thread_id}?m=${h.message_id}`)
                      }}
                    />
                  </li>
                ))}
              </ul>
            )}
            {!all && shownAll !== q && state.kind === 'done' && state.hits.length > 3 && (
              <button type="button" className="min-h-11 px-4 text-accent-text" onClick={() => setShownAll(q)}>
                Show all {state.total}
              </button>
            )}
            {(all || shownAll === q || (state.kind === 'done' && state.hits.length <= 3)) &&
              state.kind === 'done' &&
              state.more && (
                <>
                  {state.pageError && (
                    <p role="alert" className={note}>
                      {state.pageError}
                    </p>
                  )}
                  <button
                    type="button"
                    className="min-h-11 px-4 text-accent-text underline"
                    onClick={state.more}
                    disabled={state.paging}
                  >
                    {state.refresh
                      ? state.paging
                        ? 'Refreshing…'
                        : 'Refresh results'
                      : state.paging
                        ? 'Loading more…'
                        : 'Show more results'}
                  </button>
                </>
              )}
            {!all && q.length >= MIN_CHARS && set.length > 0 && (
              <KeptLine words={set} onRemove={() => setKept(NOTHING_KEPT)} />
            )}
            {!all && q.length >= MIN_CHARS && <SentMatches key={set.join()} word={q} kept={kept} />}
            {!all && named.length > 0 && <NamedThreads key={q} named={named} word={q} onOpen={park} />}
            {!all && (
              <button
                type="button"
                className="mt-3 min-h-11 w-full border-t border-line/60 px-4 text-left text-accent-text [overflow-wrap:anywhere]"
                onClick={() => setAll(true)}
              >
                Search all threads for “{q}”
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
