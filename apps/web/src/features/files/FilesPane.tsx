// The Files pane: a look at the thread's folder on the Mac, with uploads and document editing. A tree (folders open in place; a filter keeps the matches,
// also from folders not opened yet) and a viewer: Markdown rendered, any other text with line numbers, an image previewed, a PDF opened in the page viewer, a ZIP's files listed, a Word, Excel or PowerPoint file read as text and tables, and
// anything else named for what it is. In the pane column the two sit side by side; in the phone's sheet one shows at a time.

import { type AttachmentRefT, FILES_TEXT_CHUNK, FILES_TEXT_MAX, FILES_WORDING } from '@talos-app/protocol'
import {
  type Dispatch,
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useInRouterContext } from 'react-router'
import { shellFeatures } from '../../lib/native/shell.ts'
import { cn } from '../../ui/cn.ts'
import { IconBack, IconChevron, IconFile } from '../../ui/icons.tsx'
import { searchBoxKeys } from '../../ui/keys.ts'
import { Link } from '../../ui/link.tsx'
import { prefillComposer } from '../composer/composerStore.ts'
import { DocumentSelection } from '../memory/AskAboutNote.tsx'
import { CopyFile } from '../threads/CopyFile.tsx'
import { DelimitedTable } from '../threads/DelimitedTable.tsx'
import { Markdown } from '../threads/Markdown.tsx'
import { seg } from '../threads/MarkdownFileCard.tsx'
import { MediaStatus } from '../threads/MediaStatus.tsx'
import { MD_TEXT } from '../threads/markdownViewerText.ts'
import { AUTO_REHYDRATE_MAX_BYTES, mediaUrl, removedAfterDays, useMediaGate, useMediaSrc } from '../threads/media.ts'
import { PdfPreview } from '../threads/PdfPreview.tsx'
import { useLinkableThreads } from '../threads/ThreadMentionText.tsx'
import { parseDelimited } from '../threads/textFile.ts'
import { CodeView } from './CodeView.tsx'
import { EditDocument, useDocumentReload } from './DocumentEditor.tsx'
import { type FilesUploader, UploadBar, useFilesUpload } from './FilesUpload.tsx'
import { MENTION_TEXT, mentionText } from './mention.ts'
import { OfficePreview } from './OfficePreview.tsx'
import { allListed, anyCut, dirAt, FILES_TEXT, type FilesBrowser, type Row } from './useFilesBrowser.ts'
import { ZipView } from './ZipView.tsx'

const isMarkdown = (path: string) => /\.(md|markdown|mdx)$/i.test(path)
const isPicture = (r: Row) => r.kind === 'file' && /\.(png|jpe?g|gif|webp|heic)$/i.test(r.name)
const delimiter = (path: string) => (/\.tsv$/i.test(path) ? '\t' : /\.csv$/i.test(path) ? ',' : null)
/** Lines of a chunked text that are complete: a chunk ends at a code point, so a last line without its newline may be cut. */
const fullLines = (t: string) => countLines(t) - (t !== '' && !t.endsWith('\n') ? 1 : 0)
const countLines = (t: string) => t.split('\n').length - (t.endsWith('\n') ? 1 : 0)
const sizeText = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

export function FilesPane({ b, layout, line }: { b: FilesBrowser; layout: 'pane' | 'sheet'; line?: number }) {
  const showViewer = layout === 'pane' || b.viewing !== null
  const showTree = layout === 'pane' || b.viewing === null
  const u = useFilesUpload(b)
  // The files mentioned since this folder opened: the chat is another screen, so the tap says where the words went. It lives
  // here, not in the tree, which the phone's sheet unmounts while a file is open.
  const [added, setAdded] = useState<string[]>([])
  return (
    <div className={cn('flex min-h-0 flex-1', layout === 'pane' ? 'flex-row' : 'flex-col')}>
      {showTree && (
        <div
          className={cn(
            'flex min-h-0 flex-col gap-1.5',
            layout === 'pane' ? 'w-[13rem] shrink-0 border-r border-line p-2' : 'flex-1 px-1 pb-2',
          )}
        >
          <input
            type="search"
            aria-label={FILES_TEXT.filter}
            placeholder="Filter"
            value={b.filter}
            onChange={(e) => b.setFilter(e.target.value)}
            onKeyDown={searchBoxKeys({ value: b.filter, onClear: () => b.setFilter('') })}
            className={cn(
              'w-full rounded-button border border-line bg-bg px-2.5 text-sm text-text placeholder:text-text-3 focus-visible:outline-2 focus-visible:outline-focus',
              layout === 'pane' ? 'h-8' : 'h-11',
            )}
          />
          <UploadBar u={u} layout={layout} />
          <Tree b={b} layout={layout} u={u} added={added} setAdded={setAdded} />
        </div>
      )}
      {showViewer && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {layout === 'sheet' && (
            <button
              type="button"
              onClick={b.clearView}
              className="mb-1 inline-flex min-h-11 items-center gap-1.5 self-start rounded-pill px-2 text-sm text-text-2 hover:bg-surface-2"
            >
              <IconBack width={18} height={18} />
              {FILES_TEXT.back}
            </button>
          )}
          {layout === 'sheet' && <UploadBar u={u} layout={layout} />}
          <Viewer b={b} line={line} />
        </div>
      )}
    </div>
  )
}

function Tree({
  b,
  layout,
  u,
  added,
  setAdded,
}: {
  b: FilesBrowser
  layout: 'pane' | 'sheet'
  u: FilesUploader
  added: string[]
  setAdded: Dispatch<SetStateAction<string[]>>
}) {
  const list = useRef<HTMLDivElement>(null)
  const inRouter = useInRouterContext()
  const threads = useLinkableThreads(b.threadId)
  const st = b.rootState
  if (!st || st.state === 'loading') return <p className="m-0 p-2 text-sm text-text-2">{FILES_TEXT.loading}</p>
  if (st.state === 'error')
    return (
      <div className="flex flex-col items-start gap-2 p-2 text-sm text-text-2">
        <p className="m-0">{st.message}</p>
        <button
          type="button"
          onClick={b.retry}
          className="min-h-11 rounded-pill border border-line px-3 text-sm font-medium text-text hover:bg-surface-2"
        >
          {FILES_TEXT.retry}
        </button>
      </div>
    )
  const rows = b.rows
  const selected = b.viewing?.path
  // one row is in the tab order (the one on view, else the first); arrows move between rows, Right/Left open and close
  const tabRow = rows.find((r) => r.path === selected)?.path ?? rows[0]?.path
  const isExpanded = (row: Row, index: number) => b.open.has(row.path) || (rows[index + 1]?.depth ?? 0) > row.depth
  const onKey = (e: KeyboardEvent<HTMLDivElement>, r: Row, i: number) => {
    const focus = (j: number) => list.current?.querySelectorAll<HTMLElement>('[role="treeitem"]')[j]?.focus()
    const opened = isExpanded(r, i)
    if (e.key === 'ArrowDown') focus(Math.min(rows.length - 1, i + 1))
    else if (e.key === 'ArrowUp') focus(Math.max(0, i - 1))
    else if (e.key === 'Home') focus(0)
    else if (e.key === 'End') focus(rows.length - 1)
    else if (e.key === 'ArrowRight' && r.kind === 'dir' && (!opened || dirAt(b.dirs, r.path)?.state === 'error')) {
      if (opened) b.reload(r.path)
      else b.toggle(r.path)
    } else if (e.key === 'ArrowLeft' && r.kind === 'dir' && opened && b.filter.trim() === '') b.toggle(r.path)
    else if (
      (e.key === 'ArrowRight' || e.key === 'ArrowLeft') &&
      !(e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) &&
      r.path === selected &&
      isPicture(r)
    ) {
      // from the picture on view to the next one in the tree
      const to =
        e.key === 'ArrowRight'
          ? rows.findIndex((o, j) => j > i && isPicture(o))
          : rows.slice(0, i).findLastIndex(isPicture)
      if (rows[to]) {
        void b.view(rows[to].path)
        focus(to)
      }
    } else if (e.key === 'Enter' || e.key === ' ') activate(r)
    else if ((e.key === 'm' || e.key === 'M') && r.kind === 'file' && !e.ctrlKey && !e.metaKey && !e.altKey) mention(r)
    else return
    e.preventDefault()
  }
  const mention = (r: Row) => {
    prefillComposer(b.threadId, mentionText(r.path, threads), 'mention')
    setAdded((a) => (a.includes(r.path) ? a : [...a, r.path]))
  }
  const activate = (r: Row) => (r.kind === 'dir' ? b.toggle(r.path) : void b.view(r.path))
  const more = st.listing.more
  const filtering = b.filter.trim() !== ''
  const progress = !filtering
    ? null
    : b.looking
      ? FILES_TEXT.looking
      : !allListed(b.dirs)
        ? FILES_TEXT.notAllLooked
        : anyCut(b.dirs)
          ? FILES_TEXT.tooBigToSearch
          : null
  return (
    // the status line sits outside the scroller, so it is in view wherever in a long folder the tap was
    <div className="flex min-h-0 flex-1 flex-col">
      {/* a drop anywhere in the tree but on a folder row puts the file in the thread's folder */}
      <div
        {...u.dropOn('')}
        data-testid="files-drop"
        className={cn('min-h-0 flex-1 overflow-y-auto rounded-button', u.over === '' && 'outline-2 outline-focus')}
      >
        {rows.length === 0 ? (
          !b.looking && (
            <p className="m-0 p-2 text-sm text-text-2">{filtering ? FILES_TEXT.noMatch : FILES_TEXT.empty}</p>
          )
        ) : (
          <div ref={list} role="tree" aria-label={FILES_TEXT.title}>
            {rows.map((r, i) => {
              const opened = r.kind === 'dir' && isExpanded(r, i)
              const dir = dirAt(b.dirs, r.path)
              return (
                <Fragment key={r.path}>
                  <div
                    role="treeitem"
                    aria-label={r.name} // the Mention button inside is not part of the row's name
                    aria-level={r.depth + 1}
                    aria-selected={r.path === selected}
                    {...(r.kind === 'dir' ? { 'aria-expanded': opened } : {})}
                    tabIndex={r.path === tabRow ? 0 : -1}
                    onClick={() => activate(r)}
                    onKeyDown={(e) => onKey(e, r, i)}
                    {...(r.kind === 'file' ? { 'aria-keyshortcuts': 'm' } : {})}
                    {...u.dropOn(
                      r.kind === 'dir' ? r.path : r.path.includes('/') ? r.path.slice(0, r.path.lastIndexOf('/')) : '',
                    )}
                    style={{ paddingLeft: `${0.375 + r.depth * 0.875}rem` }}
                    className={cn(
                      'flex cursor-pointer items-center gap-1.5 rounded-button pr-1.5 text-sm text-text focus-visible:outline-2 focus-visible:outline-focus',
                      layout === 'pane' ? 'min-h-8' : 'min-h-11 border-b border-line last:border-b-0',
                      r.path === selected ? 'bg-surface-2 font-medium' : 'hover:bg-surface-2',
                      r.kind === 'dir' && u.over === r.path && 'outline-2 outline-focus',
                    )}
                  >
                    {r.kind === 'dir' ? (
                      <IconChevron
                        width={14}
                        height={14}
                        aria-hidden="true"
                        className={cn('shrink-0 text-text-3 transition-transform', opened && 'rotate-90')}
                      />
                    ) : (
                      <IconFile width={14} height={14} aria-hidden="true" className="shrink-0 text-text-3" />
                    )}
                    <span className="min-w-0 truncate" title={r.name}>
                      {r.name}
                    </span>
                    {r.kind === 'dir' && dir?.state === 'loading' && (
                      <span className="ml-auto text-xs text-text-3">{FILES_TEXT.loading}</span>
                    )}
                    {r.kind === 'file' && (
                      <button
                        type="button"
                        aria-label={MENTION_TEXT.actionFor(r.name)}
                        title={MENTION_TEXT.action}
                        onClick={(e) => {
                          e.stopPropagation() // not "open this file"
                          mention(r)
                        }}
                        onKeyDown={(e) => e.stopPropagation()}
                        tabIndex={-1} // arrows and m reach it from the row; a button in the tab order would be skipped by the tree
                        className={cn(
                          'ml-auto grid shrink-0 place-items-center rounded-pill text-xs font-medium text-text-2 hover:bg-surface hover:text-text focus-visible:outline-2 focus-visible:outline-focus',
                          layout === 'pane' ? 'size-6' : 'min-h-11 min-w-11',
                        )}
                      >
                        @
                      </button>
                    )}
                  </div>
                  {r.kind === 'dir' && opened && dir?.state === 'error' && (
                    <div
                      role="alert"
                      style={{ paddingLeft: `${1.5 + r.depth * 0.875}rem` }}
                      className="flex flex-wrap items-center gap-2 py-1 pr-1.5 text-xs text-danger"
                    >
                      <span className="min-w-0 break-words">{dir.message}</span>
                      <button
                        type="button"
                        onClick={() => b.reload(r.path)}
                        className="min-h-8 rounded-pill border border-line px-3 text-xs font-medium text-text hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus"
                      >
                        {FILES_TEXT.retry}
                      </button>
                    </div>
                  )}
                  {r.kind === 'dir' &&
                    b.filter.trim() === '' &&
                    b.open.has(r.path) &&
                    dir?.state === 'ok' &&
                    dir.listing.entries.length === 0 && (
                      <p
                        role="status"
                        style={{ paddingLeft: `${1.5 + r.depth * 0.875}rem` }}
                        className="m-0 py-1 text-xs text-text-3"
                      >
                        {FILES_TEXT.emptyFolder}
                      </p>
                    )}
                  {r.kind === 'dir' && b.open.has(r.path) && dir?.state === 'ok' && dir.listing.partial && (
                    <p style={{ paddingLeft: `${1.5 + r.depth * 0.875}rem` }} className="m-0 py-1 text-xs text-text-3">
                      {FILES_WORDING.partial}
                    </p>
                  )}
                </Fragment>
              )
            })}
          </div>
        )}
        {progress && (
          <p role="status" className="m-0 px-2 py-1 text-xs text-text-3">
            {progress}
          </p>
        )}
        {more > 0 && <p className="m-0 px-2 py-1 text-xs text-text-3">{FILES_TEXT.moreCount(more)}</p>}
        {st.listing.partial && <p className="m-0 px-2 py-1 text-xs text-text-3">{FILES_WORDING.partial}</p>}
      </div>
      <p
        aria-live="polite"
        data-testid="mention-status"
        className="m-0 shrink-0 px-2 py-1 text-xs break-all text-text-2 empty:hidden"
      >
        {added.length > 0 && (
          <>
            {MENTION_TEXT.added(added)}
            {inRouter && (
              <>
                {' '}
                <Link to={`/t/${encodeURIComponent(b.threadId)}`} className="underline">
                  {MENTION_TEXT.open}
                </Link>
              </>
            )}
          </>
        )}
      </p>
    </div>
  )
}

/** Most chunks one cited line may load by itself: the whole 2 MiB a file is shown to, in 160 KiB chunks, plus a few. */
const AUTO_CHUNKS = Math.ceil(FILES_TEXT_MAX / FILES_TEXT_CHUNK) + 2

function Viewer({ b, line }: { b: FilesBrowser; line?: number }) {
  const viewer = useRef<HTMLDivElement>(null)
  const v = b.viewing
  const { notice, onReload } = useDocumentReload(v?.path, () => v && void b.view(v.path))
  const [source, setSource] = useState(false)
  // a cited line past what has been read: keep reading chunks until it is loaded. It stops when a read failed (Show more
  // retries) and after a fixed number of chunks, so a file that keeps changing cannot keep the pane reading. The count
  // starts again whenever the file is opened again (the viewer leaves the 'ok' state while it loads).
  const { more } = b
  const [autoN, setAutoN] = useState(0)
  const ok = v?.state === 'ok' ? v : null
  const wanted =
    ok !== null &&
    ok.file.kind === 'text' &&
    Boolean(line) &&
    ok.file.nextOffset !== null &&
    (line ?? 0) > fullLines(ok.text)
  const needMore = wanted && !ok?.loadingMore && !ok?.moreError && autoN < AUTO_CHUNKS
  // the cited line is still not loaded and nothing is reading it any more
  const gaveUp = wanted && !ok?.loadingMore && (Boolean(ok?.moreError) || autoN >= AUTO_CHUNKS)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `more` changes with each chunk; needMore and the text length are the trigger
  useEffect(() => {
    if (ok === null) setAutoN(0)
    else if (needMore) {
      setAutoN((n) => n + 1)
      void more()
    }
  }, [needMore, ok === null, ok?.text.length])
  return (
    <div ref={viewer} data-testid="files-viewer" className="min-h-0 flex-1 overflow-auto p-3 text-sm">
      {notice}
      {v === null ? (
        <p className="m-0 text-text-2">{FILES_TEXT.pick}</p>
      ) : v.state === 'loading' ? (
        <p className="m-0 text-text-2">{FILES_TEXT.loading}</p>
      ) : v.state === 'error' ? (
        <div className="flex flex-col items-start gap-2 text-text-2">
          <p className="m-0">{v.message}</p>
          <button
            type="button"
            onClick={() => void b.view(v.path)}
            className="min-h-11 rounded-pill border border-line px-3 text-sm font-medium text-text hover:bg-surface-2"
          >
            {FILES_TEXT.retry}
          </button>
        </div>
      ) : (
        <>
          <DocumentSelection key={v.path} threadId={b.threadId} listRef={viewer} />
          <div className="mb-2 flex flex-wrap items-center gap-x-2 text-xs text-text-3">
            <Breadcrumbs b={b} path={v.path} />
            <span>· {sizeText(v.file.size)}</span>
            {v.file.media ? (
              <CopyFile key={v.path} att={v.file.media} />
            ) : (
              v.file.kind === 'text' &&
              !v.file.truncated &&
              v.file.nextOffset === null &&
              shellFeatures().includes('copy-file') &&
              new Blob([v.text]).size === v.file.size && (
                <CopyFile key={v.path} att={{ media_id: '', name: v.path, mime: 'text/plain', text: v.text }} />
              )
            )}
            {v.file.kind === 'text' && !v.file.truncated && (
              <EditDocument
                key={v.path}
                target={{ thread_id: b.threadId, path: v.path }}
                part={{ ...v.file, text: v.text }}
                onReload={onReload}
              />
            )}
          </div>
          {v.file.kind === 'text' &&
            line &&
            v.file.nextOffset === null &&
            !v.file.truncated &&
            line > countLines(v.text) && (
              <p role="status" className="m-0 mb-2 text-xs text-text-2">
                {FILES_TEXT.lineOutOfRange(line, countLines(v.text))}
              </p>
            )}
          {(gaveUp ||
            (v.file.kind === 'text' &&
              line &&
              v.file.nextOffset === null &&
              v.file.truncated &&
              line > countLines(v.text))) && (
            <p role="status" className="m-0 mb-2 text-xs text-text-2">
              {FILES_TEXT.lineNotShown(line ?? 0)}
            </p>
          )}
          {v.file.kind === 'text' ? (
            isMarkdown(v.path) && !line ? (
              <>
                <fieldset aria-label={MD_TEXT.viewAria} className="m-0 mb-2 flex min-w-0 border-0 p-0">
                  <button type="button" aria-pressed={!source} onClick={() => setSource(false)} className={seg}>
                    {MD_TEXT.rendered}
                  </button>
                  <button type="button" aria-pressed={source} onClick={() => setSource(true)} className={seg}>
                    {MD_TEXT.source}
                  </button>
                </fieldset>
                {source ? (
                  <CodeView path={v.path} text={v.text} />
                ) : (
                  <div data-ask-document={v.path} data-ask-format="rendered" className="max-w-[72ch]">
                    <Markdown text={v.text} />
                  </div>
                )}
              </>
            ) : delimiter(v.path) && !line ? (
              <DelimitedView
                key={v.path}
                path={v.path}
                text={v.text}
                partial={v.file.nextOffset !== null || v.file.truncated}
              />
            ) : (
              <CodeView path={v.path} text={v.text} line={line} />
            )
          ) : v.file.kind === 'image' && v.file.media ? (
            <ImagePreview key={v.file.media.media_id} att={v.file.media} />
          ) : v.file.kind === 'pdf' && v.file.media ? (
            <GatedFile
              key={v.file.media.media_id}
              att={v.file.media}
              ready={(url, a) => <PdfPreview url={url} id={a.media_id} name={a.name} size={a.size} fill />}
            />
          ) : v.file.kind === 'zip' && v.file.entries ? (
            <ZipView key={`${v.path} ${v.file.mtime}`} entries={v.file.entries} more={v.file.more ?? 0} />
          ) : v.file.kind === 'office' && v.file.media ? (
            <GatedFile
              key={v.file.media.media_id}
              att={v.file.media}
              ready={(url, a) => <OfficePreview url={url} name={a.name} size={a.size} />}
            />
          ) : (
            <p className="m-0 text-text-2">{v.file.message ?? FILES_TEXT.pick}</p>
          )}
          {v.moreError && (
            <p role="alert" className="m-0 mt-2 text-xs text-danger">
              {v.moreError}
            </p>
          )}
          {v.file.nextOffset !== null && (
            <button
              type="button"
              disabled={v.loadingMore}
              onClick={() => void b.more()}
              className="mt-2 min-h-11 rounded-pill border border-line px-3 text-sm font-medium text-text hover:bg-surface-2 disabled:opacity-60"
            >
              {v.loadingMore ? FILES_TEXT.loading : v.moreError ? FILES_TEXT.retry : FILES_TEXT.more}
            </button>
          )}
          {v.file.truncated && v.file.nextOffset === null && (
            <p className="m-0 mt-2 text-xs text-text-3">{FILES_TEXT.truncated}</p>
          )}
        </>
      )}
    </div>
  )
}

/** A .csv or .tsv as a table (raw text one press away). A file that does not read plainly, or one with no complete record yet, is shown raw. */
function DelimitedView({ path, text, partial }: { path: string; text: string; partial: boolean }) {
  const [raw, setRaw] = useState(false)
  const rows = useMemo(
    () => parseDelimited(text, delimiter(path) === '\t' ? '\t' : ',', partial),
    [text, path, partial],
  )
  if (!rows) return <CodeView path={path} text={text} />
  return (
    <>
      <button
        type="button"
        onClick={() => setRaw(!raw)}
        className="mb-2 min-h-11 rounded-pill border border-line px-3 text-sm font-medium text-text hover:bg-surface-2"
      >
        {raw ? FILES_TEXT.showTable : FILES_TEXT.showRaw}
      </button>
      {raw ? <CodeView path={path} text={text} /> : <DelimitedTable rows={rows} />}
      {partial && !raw && <p className="m-0 mt-2 text-xs text-text-3">{FILES_TEXT.partialData}</p>}
    </>
  )
}

/** The path of the file on view, one button per part; each opens the folder it sits in, to pick a sibling or an ancestor. */
function Breadcrumbs({ b, path }: { b: FilesBrowser; path: string }) {
  const parts = path.split('/')
  const [openAt, setOpenAt] = useState<number | null>(null)
  const triggers = useRef<(HTMLButtonElement | null)[]>([])
  const close = (i: number) => {
    setOpenAt(null)
    triggers.current[i]?.focus()
  }
  return (
    <nav
      aria-label={FILES_TEXT.crumbs}
      className="flex min-w-0 flex-wrap items-center gap-x-1"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpenAt(null)
      }}
    >
      {parts.map((name, i) => {
        const dir = parts.slice(0, i).join('/')
        const here = parts.slice(0, i + 1).join('/')
        const st = dirAt(b.dirs, dir)
        const shown = openAt === i
        return (
          <span key={here} className="relative inline-flex items-center gap-1">
            {i > 0 && <span aria-hidden="true">/</span>}
            <button
              type="button"
              ref={(el) => {
                triggers.current[i] = el
              }}
              aria-haspopup="menu"
              aria-expanded={shown}
              title={here}
              onKeyDown={(e) => {
                if (!shown || e.key !== 'Escape') return
                e.preventDefault()
                e.stopPropagation()
                close(i)
              }}
              onClick={() => {
                if (shown) return setOpenAt(null)
                setOpenAt(i)
                b.reload(dir) // a folder that has gone since it was listed shows as an error, not a stale list
              }}
              className={cn(
                'min-h-11 rounded-pill px-2 hover:bg-surface-2 sm:min-h-7',
                i === parts.length - 1 ? 'font-medium text-text' : 'text-text-2',
              )}
            >
              {name}
            </button>
            {shown && (
              <div
                role="menu"
                aria-label={FILES_TEXT.siblings(dir)}
                onKeyDown={(e) => {
                  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')]
                  const at = items.indexOf(document.activeElement as HTMLElement)
                  if (e.key === 'Escape') close(i)
                  else if (e.key === 'ArrowDown') items[Math.min(items.length - 1, at + 1)]?.focus()
                  else if (e.key === 'ArrowUp') items[Math.max(0, at - 1)]?.focus()
                  else return
                  e.preventDefault()
                  e.stopPropagation()
                }}
                className="absolute left-0 top-full z-10 mt-1 flex max-h-64 min-w-40 flex-col overflow-y-auto rounded-button border border-line bg-bg p-1 text-sm shadow-lg"
              >
                {!st || st.state === 'loading' ? (
                  <p className="m-0 p-2 text-text-2">{FILES_TEXT.loading}</p>
                ) : st.state === 'error' ? (
                  <p className="m-0 p-2 text-text-2">{st.message}</p>
                ) : (
                  st.listing.entries.map((e, k) => {
                    const target = dir ? `${dir}/${e.name}` : e.name
                    return (
                      <button
                        key={e.name}
                        type="button"
                        role="menuitem"
                        ref={
                          k === 0
                            ? (el) => {
                                if (el && !el.parentElement?.contains(document.activeElement)) el.focus()
                              }
                            : undefined
                        }
                        onClick={() => {
                          setOpenAt(null)
                          if (e.kind === 'dir') b.reveal(target)
                          else void b.view(target)
                        }}
                        className={cn(
                          'min-h-11 truncate rounded-button px-2 text-left text-text hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus sm:min-h-8',
                          target === path && 'font-medium',
                        )}
                      >
                        {e.name}
                        {e.kind === 'dir' ? '/' : ''}
                      </button>
                    )
                  })
                )}
              </div>
            )}
          </span>
        )
      })}
    </nav>
  )
}

/** A PDF, Word, Excel or PowerPoint file from the folder: probed like any attachment (a file the relay dropped comes back from the Mac, or says so with Retry), then `ready` draws it. */
function GatedFile({ att, ready }: { att: AttachmentRefT; ready: (url: string, att: AttachmentRefT) => ReactNode }) {
  const small = att.size <= AUTO_REHYDRATE_MAX_BYTES
  const { state, relayFull, retry, load, url } = useMediaGate(att, mediaUrl(att.media_id), undefined, small)
  if (state === 'ready') return ready(url, att)
  if (state === 'checking') return <span role="status">Loading {att.name}…</span>
  return (
    <MediaStatus
      relayFull={relayFull}
      what={att.name}
      state={state}
      removedDays={removedAfterDays(att.media_id)}
      onRetry={retry}
      onLoad={load}
    />
  )
}

function ImagePreview({ att }: { att: AttachmentRefT }) {
  const { src, onError, onLoad, state, relayFull, retry } = useMediaSrc(att)
  return (
    <>
      {state !== 'removed' && (
        <img
          src={src}
          alt={att.name}
          onError={onError}
          onLoad={onLoad}
          className="max-h-[70vh] max-w-full rounded-button"
        />
      )}
      {state !== 'ok' && (
        <div className="flex flex-wrap items-center gap-2">
          <MediaStatus
            what={att.name}
            relayFull={relayFull}
            state={state}
            removedDays={removedAfterDays(att.media_id)}
            onRetry={retry}
          />
          {state === 'fetching' && (
            <button type="button" onClick={retry} className="min-h-11 text-accent-text underline">
              Retry
            </button>
          )}
        </div>
      )}
    </>
  )
}
