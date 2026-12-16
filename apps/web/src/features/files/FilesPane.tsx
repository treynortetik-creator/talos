// The Files pane: a look at the thread's folder on the Mac, which can add a file (FilesUpload.tsx) but never change one. A tree (folders open in place; a filter keeps the matches
// in every folder listed so far) and a viewer: Markdown rendered, any other text with line numbers, an image previewed, and
// anything else named for what it is. In the pane column the two sit side by side; in the phone's sheet one shows at a time.
import { type AttachmentRefT, FILES_WORDING } from '@talos-app/protocol'
import { Fragment, type KeyboardEvent, useMemo, useRef, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { IconBack, IconChevron, IconFile } from '../../ui/icons.tsx'
import { searchBoxKeys } from '../../ui/keys.ts'
import { DelimitedTable } from '../threads/DelimitedTable.tsx'
import { Markdown } from '../threads/Markdown.tsx'
import { seg } from '../threads/MarkdownFileCard.tsx'
import { MediaStatus } from '../threads/MediaStatus.tsx'
import { MD_TEXT } from '../threads/markdownViewerText.ts'
import { removedAfterDays, useMediaSrc } from '../threads/media.ts'
import { parseDelimited } from '../threads/textFile.ts'
import { CodeView } from './CodeView.tsx'
import { type FilesUploader, UploadBar, useFilesUpload } from './FilesUpload.tsx'
import { dirAt, FILES_TEXT, type FilesBrowser, type Row } from './useFilesBrowser.ts'

const isMarkdown = (path: string) => /\.(md|markdown|mdx)$/i.test(path)
const delimiter = (path: string) => (/\.tsv$/i.test(path) ? '\t' : /\.csv$/i.test(path) ? ',' : null)
const countLines = (t: string) => t.split('\n').length - (t.endsWith('\n') ? 1 : 0)
const sizeText = (n: number) =>
  n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`

export function FilesPane({ b, layout, line }: { b: FilesBrowser; layout: 'pane' | 'sheet'; line?: number }) {
  const showViewer = layout === 'pane' || b.viewing !== null
  const showTree = layout === 'pane' || b.viewing === null
  const u = useFilesUpload(b)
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
          <Tree b={b} layout={layout} u={u} />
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

function Tree({ b, layout, u }: { b: FilesBrowser; layout: 'pane' | 'sheet'; u: FilesUploader }) {
  const list = useRef<HTMLDivElement>(null)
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
    else if (e.key === 'Enter' || e.key === ' ') activate(r)
    else return
    e.preventDefault()
  }
  const activate = (r: Row) => (r.kind === 'dir' ? b.toggle(r.path) : void b.view(r.path))
  const more = st.listing.more
  return (
    // a drop anywhere in the tree but on a folder row puts the file in the thread's folder
    <div
      {...u.dropOn('')}
      data-testid="files-drop"
      className={cn('min-h-0 flex-1 overflow-y-auto rounded-button', u.over === '' && 'outline-2 outline-focus')}
    >
      {rows.length === 0 ? (
        <p className="m-0 p-2 text-sm text-text-2">{b.filter.trim() ? FILES_TEXT.noMatch : FILES_TEXT.empty}</p>
      ) : (
        <div ref={list} role="tree" aria-label={FILES_TEXT.title}>
          {rows.map((r, i) => {
            const opened = r.kind === 'dir' && isExpanded(r, i)
            const dir = dirAt(b.dirs, r.path)
            return (
              <Fragment key={r.path}>
                <div
                  role="treeitem"
                  aria-level={r.depth + 1}
                  aria-selected={r.path === selected}
                  {...(r.kind === 'dir' ? { 'aria-expanded': opened } : {})}
                  tabIndex={r.path === tabRow ? 0 : -1}
                  onClick={() => activate(r)}
                  onKeyDown={(e) => onKey(e, r, i)}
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
      {more > 0 && <p className="m-0 px-2 py-1 text-xs text-text-3">{FILES_TEXT.moreCount(more)}</p>}
      {st.listing.partial && <p className="m-0 px-2 py-1 text-xs text-text-3">{FILES_WORDING.partial}</p>}
    </div>
  )
}

function Viewer({ b, line }: { b: FilesBrowser; line?: number }) {
  const v = b.viewing
  const [source, setSource] = useState(false)
  return (
    <div data-testid="files-viewer" className="min-h-0 flex-1 overflow-auto p-3 text-sm">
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
          <div className="mb-2 flex flex-wrap items-center gap-x-2 text-xs text-text-3">
            <Breadcrumbs b={b} path={v.path} />
            <span>· {sizeText(v.file.size)}</span>
          </div>
          {v.file.kind === 'text' && line && v.file.nextOffset === null && line > countLines(v.text) && (
            <p role="status" className="m-0 mb-2 text-xs text-text-2">
              {FILES_TEXT.lineOutOfRange(line, countLines(v.text))}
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
                  <CodeView text={v.text} />
                ) : (
                  <div className="max-w-[72ch]">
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
              <CodeView text={v.text} line={line} />
            )
          ) : v.file.kind === 'image' && v.file.media ? (
            <ImagePreview key={v.file.media.media_id} att={v.file.media} />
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
  if (!rows) return <CodeView text={text} />
  return (
    <>
      <button
        type="button"
        onClick={() => setRaw(!raw)}
        className="mb-2 min-h-11 rounded-pill border border-line px-3 text-sm font-medium text-text hover:bg-surface-2"
      >
        {raw ? FILES_TEXT.showTable : FILES_TEXT.showRaw}
      </button>
      {raw ? <CodeView text={text} /> : <DelimitedTable rows={rows} />}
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

function ImagePreview({ att }: { att: AttachmentRefT }) {
  const { src, onError, onLoad, state, retry } = useMediaSrc(att)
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
          <MediaStatus what={att.name} state={state} removedDays={removedAfterDays(att.media_id)} onRetry={retry} />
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
