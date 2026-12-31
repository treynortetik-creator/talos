// `/files`: Thread files. Each thread's folder on the Mac, to look through and add files to (files.list / files.read /
// files.put, FilesPane + FilesUpload). It sat under Memory until Memory became the Nyx setup screen (2026-11-27). Which
// thread is open is in the URL (`?t=<thread id>`), so Back works; old `/memory?af=<id>` links are sent here.
import { useEffect, useRef } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { useTalos } from '../../lib/client.ts'
import { IconBack } from '../../ui/icons.tsx'
import { Link } from '../../ui/link.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { useMediaQuery } from '../settings/useMedia.ts'
import { FilesPane } from './FilesPane.tsx'
import { THREAD_FILES_TITLE, threadFilesPath, useFeaturesKnown, useThreadFilesOn } from './threadFilesLink.ts'
import { dirAt, shortRoot, useFileEditing, useFilesBrowser } from './useFilesBrowser.ts'

export const THREAD_FILES_TEXT = {
  title: THREAD_FILES_TITLE,
  hint: "Each thread's folder on your Mac: look through it and add files.",
  editHint: 'View, change and add files in each thread’s folder on your Mac.',
  folder: (thread: string) => `${thread} folder`,
  off: 'Your Mac does not share thread folders. Update Talos on your Mac to look through them here.',
  none: 'No threads yet.',
  back: 'All thread files',
  missing: (dir: string) => `There is no "${dir}" folder here yet.`,
  loading: 'Loading…',
} as const

const row =
  'flex min-h-11 w-full items-center gap-3 border-b border-line/60 px-4 py-2 text-left text-text no-underline hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus'

export function ThreadFilesScreen() {
  const [sp] = useSearchParams()
  const navigate = useNavigate()
  // Set by the folder list's own links: the list is then the entry just before this one, so Back goes there, not to a copy of it.
  const fromList = (useLocation().state as { fromFolderList?: boolean } | null)?.fromFolderList === true
  const on = useThreadFilesOn()
  const known = useFeaturesKnown()
  const t = sp.get('t')
  return (
    <section className="flex h-full min-h-0 flex-col overflow-y-auto" data-testid="thread-files">
      <header className="border-b border-line/60 p-4">
        <h1 className="m-0 font-display text-2xl font-semibold">{THREAD_FILES_TEXT.title}</h1>
      </header>
      {!on && !known ? (
        <p role="status" className="m-0 px-4 pt-2 text-sm text-text-2" data-testid="thread-files-loading">
          {THREAD_FILES_TEXT.loading}
        </p>
      ) : !on ? (
        <p className="m-0 px-4 pt-2 text-sm text-text-2" data-testid="thread-files-off">
          {THREAD_FILES_TEXT.off}
        </p>
      ) : t ? (
        <>
          {/* From the list: step back to it. Any other way in (a direct folder link): replace this entry with the list, so
              the browser's Back after this goes where the list was opened from, not into the folder again. */}
          <Link
            to="/files"
            replace
            onClick={(e) => {
              if (!fromList) return
              e.preventDefault()
              void navigate(-1)
            }}
            className="mx-2 mt-1 inline-flex min-h-11 items-center gap-1 self-start rounded-button px-2 text-sm text-accent-text"
          >
            <IconBack width={18} height={18} aria-hidden="true" />
            {THREAD_FILES_TEXT.back}
          </Link>
          <ThreadFolder
            key={t}
            threadId={t}
            cite={sp.get('path')}
            line={Number(sp.get('line')) || undefined}
            dir={sp.get('dir')}
          />
        </>
      ) : (
        <ThreadFolderList />
      )}
    </section>
  )
}

/** The threads whose folder can be opened. */
function ThreadFolderList() {
  const editing = useFileEditing()
  const all = useTalos((s) => s.threads) // filtered here: a selector that builds a new array re-renders forever
  const threads = all.filter((x) => !x.archived)
  return (
    <section aria-label={THREAD_FILES_TEXT.title} className="pt-1">
      <p className="m-0 px-4 pb-2 text-sm text-pretty text-text-2">
        {editing ? THREAD_FILES_TEXT.editHint : THREAD_FILES_TEXT.hint}
      </p>
      {threads.length === 0 ? (
        <p className="m-0 px-4 text-sm text-text-2">{THREAD_FILES_TEXT.none}</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {threads.map((x) => (
            <li key={x.id}>
              <Link
                to={threadFilesPath(x.id)}
                state={{ fromFolderList: true }}
                className={row}
                data-testid={`thread-folder-${x.id}`}
              >
                <ThreadIcon id={x.id} icon={x.icon} color={x.color} size={20} />
                <span data-mask className="min-w-0 flex-1 truncate">
                  {THREAD_FILES_TEXT.folder(x.name)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** On a phone the preview replaces the tree. Give it one history entry, keeping the file path out of the URL. */
function useThreadFolder(threadId: string, wide: boolean) {
  const b = useFilesBrowser(threadId)
  const { view, clearView } = b
  const { pathname, search, hash, state } = useLocation()
  const navigate = useNavigate()
  const preview: string | undefined = state?.filePreview

  useEffect(() => {
    if (preview) void view(preview)
    else clearView()
  }, [preview, view, clearView])

  if (wide && !preview) return b
  return {
    ...b,
    view: async (path: string) => {
      if (path === preview) return view(path) // retry the read in place
      await navigate(
        { pathname, search, hash },
        { state: { ...state, filePreview: path }, replace: Boolean(preview), preventScrollReset: true },
      )
    },
    clearView: preview ? () => void navigate(-1) : clearView,
  }
}

/** One thread's folder: the tree and a file beside it on a wide screen, one at a time on a phone. */
function ThreadFolder({
  threadId,
  cite,
  line,
  dir,
}: {
  threadId: string
  cite: string | null
  line: number | undefined
  dir: string | null
}) {
  const wide = useMediaQuery('(min-width: 768px)')
  const b = useThreadFolder(threadId, wide)
  // A reply's file citation (`?path=&line=`) opens that file once, at the cited line; a missing file shows the viewer's error.
  const { view, available, reveal } = b
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per citation
  useEffect(() => {
    if (cite && available) void view(cite)
  }, [cite, available])
  // A link to a folder in here (`?dir=`, the Memory link) opens it in the tree once; closing it by hand keeps it closed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per link
  useEffect(() => {
    if (dir && available) reveal(dir)
  }, [dir, available])
  // The tree has no row for a folder that is not there, so its error would show nowhere. One that is listed shows its own.
  const listing = b.rootState?.state === 'ok' ? b.rootState.listing : null
  const missing =
    dir !== null &&
    listing !== null &&
    dirAt(b.dirs, dir)?.state === 'error' &&
    !listing.entries.some((e) => e.kind === 'dir' && e.name === dir.split('/')[0])
  const name = useTalos((s) => s.threads.find((x) => x.id === threadId)?.name ?? threadId)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [])
  return (
    <div className="flex min-h-[24rem] flex-1 flex-col gap-2 p-2" data-testid="thread-folder">
      {/* the folder's name is its heading, and takes focus when it opens: the row that was pressed is gone */}
      <h2 data-mask ref={heading} tabIndex={-1} className="m-0 px-2 text-base font-medium outline-none">
        {THREAD_FILES_TEXT.folder(name)}
      </h2>
      <p className="m-0 px-2 text-sm text-text-2">
        {b.subtitle}
        {b.root ? (
          <span title={b.root} className="[overflow-wrap:anywhere]">
            {' '}
            · {shortRoot(b.root)}
          </span>
        ) : null}
      </p>
      {missing && (
        <p role="status" className="m-0 px-2 text-sm text-text-2" data-testid="folder-missing">
          {THREAD_FILES_TEXT.missing(dir)}
        </p>
      )}
      <FilesPane b={b} layout={wide ? 'pane' : 'sheet'} line={cite && b.viewing?.path === cite ? line : undefined} />
    </div>
  )
}
