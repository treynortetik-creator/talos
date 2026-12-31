// The Files sheet's body: the files sent in Talos, by the owner or an agent, across every thread (files.sent). A phone gets
// rows under day headings; a desktop gets a table whose Thread column jumps to the message, with audio playable in the row.
// A file the Mac removed stays listed, greyed, name and date only. The list is asked for each time this mounts.

import { type AttachmentRefT, type PageInfoT, type SentFileT, sentFileType } from '@talos-app/protocol'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { clockTime, formatDuration, timeLabel } from '../../lib/format.ts'
import { Button, cn, Input } from '../../ui/index.ts'
import { ESCAPE_BOX, searchBoxKeys } from '../../ui/keys.ts'
import { Link } from '../../ui/link.tsx'
import { FrameOverlay, SandboxedFrame } from '../../ui/SandboxedFrame.tsx'
import { ThreadOption } from '../../ui/ThreadOption.tsx'
import { usePageLinks } from '../pages/pageLinks.ts'
import { pageFrameUrl, pageShareLabel } from '../pages/pagesData.ts'
import { Marked } from '../search/Marked.tsx'
import { audioLineText, useAudioLine } from '../threads/AudioLines.tsx'
import { useAudio } from '../threads/audioPlayer.ts'
import { ImageViewer } from '../threads/ImageViewer.tsx'
import { eachOnce } from '../threads/pictures.ts'
import { useListViewer } from '../threads/useImageViewer.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { fileNameMatches, type LibraryRow, pageMatches } from './libraryLogic.ts'
import { Opener } from './Opener.tsx'
import { PinnedSection } from './pins.tsx'
import {
  countLabel,
  DATE_LABEL,
  type DateRange,
  daysLabel,
  filtersOn,
  groupByDay,
  type KeptFilters,
  KIND_CHIPS,
  rowKey,
  SENT_TEXT,
  sizeLabel,
  TYPE_CHIPS,
  tileLabel,
} from './sentLogic.ts'
import { isAudio, type OpenState, useOpenSent } from './useOpenSent.ts'
import { type SentFiles as SentFilesState, useSentFiles } from './useSentFiles.ts'

const pill =
  'min-h-11 rounded-pill border border-line bg-surface px-3 text-sm text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus'

export function SentFiles({
  layout,
  onClose,
  here,
  kept,
  onFilters,
}: {
  layout: 'list' | 'table'
  onClose?: () => void
  /** The phone's search: opens on this thread, the filters folded away and the name box left to the search's own. */
  here?: string
  /** The filters as they were left, and where to say what they are now (the typed search keeps them). */
  kept?: KeptFilters
  onFilters?: (f: KeptFilters) => void
}) {
  const s = useSentFiles(here ? { threadId: here, from: 'any' } : {}, kept)
  const { kind, type, range, from: whose } = s.filters
  useEffect(() => onFilters?.({ kind, type, range, from: whose }), [kind, type, range, whose, onFilters])
  const [folded, setFolded] = useState(true)
  const o = useOpenSent(s.files)
  const threads = useTalos((st) => st.threads)
  const agent = useAgentName()
  const threadName = (id: string) => threads.find((t) => t.id === id)?.name ?? id
  const from = (f: SentFileT) => (f.author === 'owner' ? 'you' : agent)
  const anyRemoved = s.files.some((f) => f.removed)
  const [openPage, setOpenPage] = useState<PageInfoT | null>(null)
  const { viewer, openViewer, closeViewer } = useListViewer()
  const list = useRef<HTMLDivElement>(null)
  const rows = s.rows
  // In "This thread" every row is this thread's: its name would only repeat itself
  const hideThread = !!here && s.filters.threadId === here
  const narrowed = filtersOn(hideThread ? { ...s.filters, threadId: '' } : s.filters)
  const props = { rows, o, threadName, onPage: setOpenPage, onPicture: openViewer, hideThread }
  // the Mac is away (or too old) but the relay's pages are here: list them and say why the files are not
  const pagesOnly = s.unavailable !== null && rows.length > 0

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="sent-files">
      <PinnedSection hideEmpty={!!here} />
      {here && (
        <div className="flex shrink-0 items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={!folded}
            className="min-h-11 rounded-pill px-2 text-sm text-text-2 underline"
            onClick={() => setFolded((v) => !v)}
          >
            Filters
          </button>
          <select
            aria-label="Which threads"
            className="min-h-11 max-w-[60%] bg-bg text-sm font-semibold text-accent-text"
            value={s.filters.threadId === here || !s.filters.threadId ? s.filters.threadId : 'other'}
            onChange={(e) => s.set({ threadId: e.target.value })}
          >
            <option value={here}>This thread</option>
            <option value="">{SENT_TEXT.allThreads}</option>
            {s.filters.threadId && s.filters.threadId !== here && (
              <ThreadOption value="other">{threadName(s.filters.threadId)}</ThreadOption>
            )}
          </select>
        </div>
      )}
      {(!here || !folded) && <Filters onClose={onClose} s={s} threads={threads} agent={agent} here={here} />}
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto" data-testid="sent-files-scroll">
        {pagesOnly && (
          <p role="status" className="m-0 px-3 pt-2 text-sm text-text-2" data-testid="sent-files-unavailable">
            {s.unavailable === SENT_TEXT.offline ? SENT_TEXT.filesNeedMac : s.unavailable}
          </p>
        )}
        {s.pagesFailed && (
          <p role="alert" className="m-0 px-3 pt-2 text-sm text-text-2" data-testid="library-pages-failed">
            {SENT_TEXT.pagesFailed}
          </p>
        )}
        {rows.length > 0 ? (
          layout === 'list' ? (
            <List {...props} from={from} />
          ) : (
            // sized by its own room: at the largest text size the time takes two lines, so it and the name both fit
            <div className="@container">
              <Table {...props} />
            </div>
          )
        ) : s.unavailable ? (
          <p role="status" className="m-0 p-3 text-sm text-text-2" data-testid="sent-files-unavailable">
            {s.unavailable}
          </p>
        ) : s.error ? (
          <div className="flex flex-col items-start gap-2 p-3">
            <p role="alert" className="m-0 text-sm text-text-2">
              {s.error}
            </p>
            <Button variant="outline" onClick={s.retry}>
              {SENT_TEXT.retry}
            </Button>
          </div>
        ) : (
          <p role="status" className="m-0 p-3 text-sm text-text-2">
            {s.loading || s.pagesPending
              ? SENT_TEXT.loading
              : s.hasMore
                ? SENT_TEXT.noMatchYet
                : narrowed
                  ? s.filters.from === 'any'
                    ? SENT_TEXT.noMatchAny
                    : s.filters.from === 'owner'
                      ? SENT_TEXT.noMatchFromYou
                      : SENT_TEXT.noMatchFromAgent(agent)
                  : s.filters.from === 'any'
                    ? hideThread
                      ? SENT_TEXT.emptyThread
                      : SENT_TEXT.emptyAny
                    : s.filters.from === 'owner'
                      ? SENT_TEXT.emptyFromYou
                      : SENT_TEXT.emptyFromAgent(agent)}
          </p>
        )}
        {s.error && rows.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 px-3 pt-2">
            <p role="alert" className="m-0 text-sm text-text-2" data-testid="sent-files-more-error">
              {s.error}
            </p>
            {s.files.length === 0 && (
              <Button variant="outline" onClick={s.retry}>
                {SENT_TEXT.retry}
              </Button>
            )}
          </div>
        )}
        {s.more && !s.unavailable && (
          <div className="flex justify-center p-2">
            <Button variant="ghost" onClick={() => void s.more?.()} disabled={s.loading}>
              {s.loading ? SENT_TEXT.loading : SENT_TEXT.more}
            </Button>
          </div>
        )}
        {!s.unavailable && !s.error && !s.loading && rows.length > 0 && !s.hasMore && (
          <div className="flex flex-col gap-1 px-3 py-3 text-xs text-text-2" data-testid="sent-files-end">
            <p className="m-0">{daysLabel(s.days)}</p>
            {anyRemoved && <p className="m-0">{SENT_TEXT.removed}</p>}
            {s.filters.from === 'agent' && <p className="m-0">{SENT_TEXT.widgetsNote}</p>}
          </div>
        )}
      </div>
      <PageOverlay page={openPage} onClose={() => setOpenPage(null)} />
      <SentPictures picture={viewer} onClose={closeViewer} s={s} rows={rows} list={list} />
    </div>
  )
}

/** A sent page opened full screen; nothing while none is open. */
function PageOverlay({ page, onClose }: { page: PageInfoT | null; onClose: () => void }) {
  if (!page) return null
  return (
    <FrameOverlay includePage title={page.title} onClose={onClose}>
      <SandboxedFrame
        title={`${page.title} (full screen)`}
        src={pageFrameUrl(page.id)}
        tabIndex={0}
        openLinks
        className="block min-h-0 w-full flex-1 bg-surface"
      />
    </FrameOverlay>
  )
}

/** A picture of the list opened in the viewer; its arrows go down and up the list. */
function SentPictures({
  picture,
  onClose,
  s,
  rows,
  list,
}: {
  picture: AttachmentRefT | null
  onClose: () => void
  s: SentFilesState
  rows: LibraryRow[]
  list: RefObject<HTMLElement | null>
}) {
  const files = picture ? rows.flatMap((r) => (r.kind === 'file' && !r.f.removed ? r.f.file : [])) : []
  return (
    <ImageViewer
      att={picture}
      onClose={onClose}
      pictures={eachOnce(files.filter((f) => sentFileType(f) === 'images'))}
      more={(d) => (d > 0 && !s.loading ? s.more?.() : undefined)}
      unread={{ after: s.hasMore }}
      list={list}
    />
  )
}

/** The one list's Files group: names matching the typed word, in every thread, opened the same way as in the list. */
export function SentMatches({ word, kept }: { word: string; kept?: KeptFilters }) {
  const s = useSentFiles({ from: 'any' }, kept)
  const o = useOpenSent(s.files)
  const threads = useTalos((st) => st.threads)
  const agent = useAgentName()
  const [openPage, setOpenPage] = useState<PageInfoT | null>(null)
  const { viewer, openViewer, closeViewer } = useListViewer()
  const list = useRef<HTMLDivElement>(null)
  const { setNameInput } = s
  useEffect(() => setNameInput(word), [word, setNameInput])
  // the filter follows the box a moment later: until then, rows of the older word are dropped here
  const rows = s.rows.filter((r) =>
    r.kind === 'page'
      ? pageMatches(r.page, { ...s.filters, name: word }, Date.now())
      : fileNameMatches(r.f, { ...s.filters, name: word }),
  )
  // read this far without a match, and there is more to read
  const notYet = rows.length === 0 && s.filters.name === word && !s.loading && !!s.more
  // an open picture stays while a reconnect asks for the list again
  if (rows.length === 0 && !viewer && !s.error && !s.unavailable && !s.pagesFailed && !notYet) return null
  return (
    <section aria-label="Files" className="px-2">
      <h2 className="m-0 px-2 pt-4 text-sm font-semibold text-text-2">Files</h2>
      {(s.unavailable || s.error) && (
        <p role="status" className="m-0 px-2 py-2 text-sm text-text-2">
          {s.unavailable ?? s.error}
        </p>
      )}
      {(s.pagesFailed || notYet) && (
        <p role="status" className="m-0 px-2 py-2 text-sm text-text-2">
          {s.pagesFailed ? SENT_TEXT.pagesFailed : SENT_TEXT.noMatchYet}
        </p>
      )}
      <div ref={list}>
        <List
          rows={rows}
          o={o}
          from={(f) => (f.author === 'owner' ? 'you' : agent)}
          threadName={(id) => threads.find((t) => t.id === id)?.name ?? id}
          onPage={setOpenPage}
          onPicture={openViewer}
          mark={word}
        />
      </div>
      {s.more && (
        <Button variant="ghost" onClick={() => void s.more?.()} disabled={s.loading}>
          {s.loading ? SENT_TEXT.loading : SENT_TEXT.more}
        </Button>
      )}
      <PageOverlay page={openPage} onClose={() => setOpenPage(null)} />
      <SentPictures picture={viewer} onClose={closeViewer} s={s} rows={rows} list={list} />
    </section>
  )
}

/** The two halves of Files: what the agent sent (where it opens) and what the owner sent. Left and right arrows move between them. */
function Whose({ s, agent, both }: { s: SentFilesState; agent: string; both: boolean }) {
  const sides = [
    ...(both ? ([{ id: 'any', label: 'All' }] as const) : []),
    { id: 'agent', label: `From ${agent}` },
    { id: 'owner', label: SENT_TEXT.fromYou },
  ] as const
  return (
    <div
      role="radiogroup"
      aria-label={SENT_TEXT.whose}
      data-testid="sent-files-whose"
      className="grid auto-cols-fr grid-flow-col gap-1 rounded-pill bg-surface-2 p-1"
    >
      {sides.map((side, i) => {
        const chosen = s.filters.from === side.id
        return (
          // biome-ignore lint/a11y/useSemanticElements: a two-part switch (as the type chips): native radios would need hidden inputs
          <button
            key={side.id}
            type="button"
            role="radio"
            aria-checked={chosen}
            tabIndex={chosen ? 0 : -1}
            title={side.label}
            onClick={() => !chosen && s.set({ from: side.id })}
            onKeyDown={(e) => {
              if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
              e.preventDefault()
              const at = (i + (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? sides.length - 1 : 1)) % sides.length
              const to = sides[at]
              if (!to) return
              s.set({ from: to.id })
              const group = e.currentTarget.parentElement
              requestAnimationFrame(() =>
                (group?.querySelectorAll('[role="radio"]')[at] as HTMLElement | undefined)?.focus(),
              )
            }}
            className={cn(
              'min-h-11 min-w-0 truncate rounded-pill px-3 text-sm text-text-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
              chosen && 'bg-surface font-semibold text-text shadow-sm',
            )}
          >
            {side.label}
          </button>
        )
      })}
    </div>
  )
}

/** One row of chips, one chosen (as the theme picker); the arrow keys move along it. */
function Chips<T extends string>({
  label,
  chips,
  value,
  onPick,
}: {
  label: string
  chips: ReadonlyArray<{ id: T; label: string }>
  value: T
  onPick: (v: T) => void
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex gap-2 overflow-x-auto pb-0.5">
      {chips.map((c, at) => {
        const chosen = value === c.id
        return (
          // biome-ignore lint/a11y/useSemanticElements: chips, one chosen (as the theme picker): native radios would need hidden inputs
          <button
            key={c.id}
            type="button"
            role="radio"
            aria-checked={chosen}
            tabIndex={chosen ? 0 : -1}
            onClick={() => !chosen && onPick(c.id)}
            onKeyDown={(e) => {
              const step =
                e.key === 'ArrowRight' || e.key === 'ArrowDown'
                  ? 1
                  : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
                    ? -1
                    : 0
              if (!step) return
              e.preventDefault()
              const i = (at + step + chips.length) % chips.length
              const to = chips[i]
              if (!to) return
              onPick(to.id)
              const group = e.currentTarget.parentElement
              requestAnimationFrame(() =>
                (group?.querySelectorAll('[role="radio"]')[i] as HTMLElement | undefined)?.focus(),
              )
            }}
            className={cn(pill, 'shrink-0', chosen && 'border-accent bg-accent/15 font-semibold')}
          >
            {c.label}
          </button>
        )
      })}
    </div>
  )
}

function Filters({
  onClose,
  s,
  threads,
  agent,
  here,
}: {
  here: string | undefined
  s: SentFilesState
  onClose: (() => void) | undefined
  threads: Array<{ id: string; name: string; archived?: boolean }>
  agent: string
}) {
  const on = filtersOn({ ...s.filters, name: s.nameInput, ...(here && { threadId: '' }) })
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <Whose s={s} agent={agent} both={!!here} />
      {!here && (
        <Input
          type="search"
          placeholder={SENT_TEXT.search}
          aria-label={SENT_TEXT.search}
          value={s.nameInput}
          onChange={(e) => s.setNameInput(e.target.value)}
          {...(onClose && ESCAPE_BOX)}
          onKeyDown={searchBoxKeys({
            value: s.nameInput,
            onClear: () => s.setNameInput(''),
            ...(onClose && { onClose }),
          })}
          data-testid="sent-files-search"
        />
      )}
      <Chips label="Kind" chips={KIND_CHIPS} value={s.filters.kind} onPick={(kind) => s.set({ kind, type: 'all' })} />
      {s.filters.kind === 'files' && (
        <Chips label="File type" chips={TYPE_CHIPS} value={s.filters.type} onPick={(type) => s.set({ type })} />
      )}
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset would add a border and legend; this is a toolbar of filters */}
      <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Date"
          className={pill}
          value={s.filters.range}
          onChange={(e) => s.set({ range: e.target.value as DateRange })}
        >
          {(Object.keys(DATE_LABEL) as DateRange[]).map((r) => (
            <option key={r} value={r}>
              {DATE_LABEL[r]}
            </option>
          ))}
        </select>
        <select
          aria-label="Thread"
          className={cn(pill, 'max-w-[11rem]')}
          value={s.filters.threadId}
          onChange={(e) => s.set({ threadId: e.target.value })}
        >
          <option value="">{SENT_TEXT.allThreads}</option>
          {threads.map((t) => (
            <ThreadOption key={t.id} value={t.id}>
              {t.name}
            </ThreadOption>
          ))}
        </select>
        {on && (
          <>
            <span className="text-sm text-text-2" data-testid="sent-files-count">
              {countLabel(s.rows.length, s.hasMore, s.filters.kind)}
            </span>
            <button type="button" className="min-h-11 px-2 text-sm text-accent" onClick={s.clear}>
              {SENT_TEXT.clear}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

type RowProps = {
  rows: LibraryRow[]
  o: ReturnType<typeof useOpenSent>
  from: (f: SentFileT) => string
  threadName: (id: string) => string
  /** A published page opens full screen in its sandboxed frame. */
  onPage: (p: PageInfoT) => void
  onPicture: (picture: AttachmentRefT) => void
  hideThread?: boolean
  /** The typed word, marked in the names (phone list). */
  mark?: string
}

/** A published page's square: says PAGE, like a file's says its type. */
const PageTile = () => (
  <span
    aria-hidden="true"
    className="grid size-11 shrink-0 place-items-center rounded-button border border-accent/40 bg-accent/10 text-[11px] font-semibold tracking-wide text-accent-text"
  >
    PAGE
  </span>
)

function Tile({ f }: { f: SentFileT }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-11 shrink-0 place-items-center rounded-button border border-line bg-surface-2 text-[11px] font-semibold tracking-wide text-text-2"
    >
      {tileLabel(f.file)}
    </span>
  )
}

const stateWords = (st: OpenState | undefined) =>
  st === 'gone'
    ? SENT_TEXT.gone
    : st === 'fetching'
      ? SENT_TEXT.fetching
      : st === 'failed'
        ? SENT_TEXT.openFailed
        : st === 'full'
          ? SENT_TEXT.relayFull
          : st === 'removed'
            ? SENT_TEXT.removedForever
            : null

function List({ rows, o, from, threadName, onPage, onPicture, hideThread, mark }: RowProps) {
  const links = usePageLinks()
  const thread = (id: string) => (hideThread ? '' : ` · ${threadName(id)} thread`)
  const named = (name: string) => (mark === undefined ? name : <Marked text={name} word={mark} />)
  const now = Date.now()
  const row = 'flex min-h-14 w-full items-center gap-3 rounded-button px-2 py-1.5 text-left'
  return (
    <div className="flex flex-col">
      {groupByDay(rows, now).map((g) => (
        <section key={g.label} aria-label={g.label}>
          <h3 className="m-0 px-2 pt-3 pb-1 text-xs font-semibold text-text-2">{g.label}</h3>
          <ul className="m-0 list-none p-0">
            {g.files.map((r) => {
              if (r.kind === 'page')
                return (
                  <li key={r.key} data-testid="sent-file" data-kind="page">
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      className={cn(row, 'hover:bg-surface-2')}
                      onClick={() => onPage(r.page)}
                    >
                      <PageTile />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-medium">{named(r.page.title)}</span>
                        <span data-mask={!hideThread || undefined} className="truncate text-xs text-text-2">
                          {`${SENT_TEXT.page}${thread(r.page.thread_id)} · ${links.find(r.page.id) ? 'Shared by link' : pageShareLabel(r.page.share, now)}`}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-text-2">{clockTime(r.at)}</span>
                    </button>
                  </li>
                )
              const f = r.f
              const words = stateWords(o.states[rowKey(f)])
              return (
                <li
                  key={r.key}
                  className="flex items-center [&>:first-child]:min-w-0"
                  data-testid="sent-file"
                  data-kind="file"
                  data-removed={f.removed || undefined}
                >
                  <Opener
                    f={f}
                    o={o}
                    onPicture={onPicture}
                    className={cn(row, f.removed ? 'opacity-50' : 'hover:bg-surface-2')}
                  >
                    <Tile f={f} />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium">{named(f.file.name)}</span>
                      {!f.removed && (
                        <RowWords
                          f={f}
                          words={words ?? `From ${from(f)}${thread(f.thread_id)} · ${sizeLabel(f.file)}`}
                          mask={!hideThread && !words}
                          className="truncate text-xs text-text-2"
                        />
                      )}
                    </span>
                    <span className="shrink-0 text-xs text-text-2">{clockTime(f.created_at)}</span>
                  </Opener>
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </div>
  )
}

function Table({ rows, o, threadName, onPage, onPicture }: Omit<RowProps, 'from'>) {
  const links = usePageLinks()
  const now = Date.now()
  const th = 'px-2 py-2 text-left text-xs font-semibold text-text-2'
  return (
    <table className="w-full border-collapse text-sm">
      <thead>
        <tr className="border-b border-line">
          <th scope="col" className={th}>
            <span className="sr-only">Type</span>
          </th>
          <th scope="col" className={th}>
            Name
          </th>
          <th scope="col" className={th}>
            Thread
          </th>
          <th scope="col" className={th}>
            Size
          </th>
          <th scope="col" className={th}>
            Sent
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          if (r.kind === 'page')
            return (
              <tr key={r.key} data-testid="sent-file" data-kind="page" className="border-b border-line/60">
                <td className="px-2 py-1.5 align-middle">
                  <PageTile />
                </td>
                <td className="w-full max-w-0 px-2 py-1.5 align-middle">
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => onPage(r.page)}
                    className="flex min-h-11 max-w-full items-center gap-2 truncate text-left font-medium hover:underline"
                  >
                    <span className="truncate">{r.page.title}</span>
                  </button>
                  <span className="block text-xs text-text-2">
                    {links.find(r.page.id) ? 'Shared by link' : pageShareLabel(r.page.share, now)}
                  </span>
                </td>
                <td className="px-2 py-1.5 align-middle">
                  <Link data-mask to={`/t/${r.page.thread_id}`} className="text-accent hover:underline">
                    {threadName(r.page.thread_id)}
                  </Link>
                </td>
                <td className="px-2 py-1.5 align-middle" />
                <td className="whitespace-nowrap px-2 py-1.5 align-middle text-text-2 @max-[24em]:whitespace-normal">
                  {timeLabel(r.at, now)}
                </td>
              </tr>
            )
          const f = r.f
          const st = o.states[rowKey(f)]
          const words = stateWords(st)
          const td = 'px-2 py-1.5 align-middle'
          return (
            <tr
              key={r.key}
              data-testid="sent-file"
              data-kind="file"
              data-removed={f.removed || undefined}
              className={cn('border-b border-line/60', f.removed && 'opacity-50')}
            >
              <td className={td}>
                <Tile f={f} />
              </td>
              <td className={cn(td, 'w-full max-w-0')}>
                <div className="flex items-center justify-between">
                  <Opener
                    f={f}
                    o={o}
                    onPicture={onPicture}
                    className="flex min-h-11 max-w-full items-center gap-2 truncate text-left font-medium hover:underline"
                  >
                    {isAudio(f) && !f.removed && <span aria-hidden="true">▶</span>}
                    <span className="truncate">{f.file.name}</span>
                  </Opener>
                </div>
                <RowWords f={f} words={words} className="block text-xs text-text-2" />
                {!f.removed && isAudio(f) && <Progress f={f} />}
              </td>
              <td className={td}>
                {f.removed ? null : (
                  <Link data-mask to={`/t/${f.thread_id}?m=${f.message_id}`} className="text-accent hover:underline">
                    {threadName(f.thread_id)}
                  </Link>
                )}
              </td>
              <td className={cn(td, 'whitespace-nowrap text-text-2')}>{f.removed ? null : sizeLabel(f.file)}</td>
              <td className={cn(td, 'whitespace-nowrap text-text-2 @max-[24em]:whitespace-normal')}>
                {timeLabel(f.created_at, now)}
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

/** A row's second line: what the player says about this audio row (refused, waiting for data) takes the place of `words`. */
function RowWords({
  f,
  words,
  className,
  mask,
}: {
  f: SentFileT
  words: string | null
  className: string
  mask?: boolean
}) {
  const line = useAudioLine(`${f.message_id}:${f.file.media_id}`)
  const text = line ? audioLineText(line) : words
  return text ? (
    <span data-mask={mask && !line} className={className} data-testid={line ? `audio-${line}` : undefined}>
      {text}
    </span>
  ) : null
}

/** An audio row's progress while the player plays it. */
function Progress({ f }: { f: SentFileT }) {
  const key = `${f.message_id}:${f.file.media_id}`
  // plain values only: a selector that builds an object re-renders forever (React #185)
  const mine = useAudio((d) => d.item?.key === key)
  const cur = useAudio((d) => (d.item?.key === key ? d.cur : 0))
  const known = useAudio((d) => (d.item?.key === key ? d.duration : 0))
  const p = mine ? { cur, dur: known || (f.file.duration_ms ?? 0) / 1000 } : null
  if (!p || p.dur <= 0) return null
  return (
    <span className="mt-1 flex items-center gap-2" data-testid="sent-file-progress">
      <span className="h-1 w-32 overflow-hidden rounded-pill bg-line">
        <span className="block h-full bg-accent" style={{ width: `${Math.min(100, (p.cur / p.dur) * 100)}%` }} />
      </span>
      <span className="whitespace-nowrap text-xs text-text-2">
        {formatDuration(p.cur * 1000)} / {formatDuration(p.dur * 1000)}
      </span>
    </span>
  )
}
