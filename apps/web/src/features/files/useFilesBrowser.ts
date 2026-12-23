// What the Files pane knows about a thread's folder: the folders it has listed (asked of the Mac one at a time, as they are
// opened), which are open, the filter, and the file on view (text comes in chunks; "Show more" asks for the next one).
import { FILES_PUT_FEATURE, FILES_WORDING } from '@talos-app/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { type FilesFile, type FilesListing, useFeature } from '../../lib/v2Client.ts'

export type DirState =
  | { state: 'loading' }
  | { state: 'ok'; listing: FilesListing }
  | { state: 'error'; message: string }
export type Viewing =
  | { path: string; state: 'loading' }
  | { path: string; state: 'ok'; file: FilesFile; text: string; loadingMore: boolean; moreError?: string }
  | { path: string; state: 'error'; message: string }
export type Row = { path: string; name: string; kind: 'dir' | 'file'; depth: number; size?: number }

export const FILES_TEXT = {
  title: 'Files',
  subtitle: 'read-only',
  /** On a Mac that takes uploads (files-put/1): files can be added, never changed or deleted. */
  subtitleUploads: 'view and add files',
  filter: 'Filter files',
  loading: 'Loading…',
  retry: 'Try again',
  empty: 'Nothing to show in this folder.',
  emptyFolder: 'This folder is empty.',
  noMatch: 'Nothing listed here matches.',
  /** The filter sees only the folders listed so far; some folder here has not been. */
  noMatchInOpened:
    'No match. Only looked in the folders you opened. To look further, clear the filter and open more folders.',
  pick: 'Pick a file to see it here.',
  more: 'Show more',
  truncated: 'The rest of this file is not shown: it is longer than the pane shows.',
  back: 'All files',
  crumbs: 'File path',
  siblings: (dir: string) => `Files in ${dir || 'the folder'}`,
  lineOutOfRange: (line: number, total: number) => `Line ${line} is past the end of this file, which has ${total}.`,
  lineNotShown: (line: number) => `Line ${line} is past the part of this file shown here.`,
  close: 'Close Files',
  offline: "Your Mac is offline, so its files can't be shown.",
  moreCount: FILES_WORDING.more,
  showRaw: 'Show raw text',
  showTable: 'Show table',
  zipTable: 'Files in this ZIP',
  zipTop: 'Inside this ZIP',
  zipUp: 'Back to the folder above',
  /** Never "in all": the list may be cut, and hidden names are left out without being counted. */
  zipHow: 'You can look, but not open a file from here. Ask your agent to unpack the ZIP if you need one.',
  zipEmpty: 'Nothing to show in this ZIP.',
  partialData: 'Partial data: more of this file is not loaded yet.',
} as const

const say = (e: unknown): string =>
  e instanceof TalosClientError && e.code === 'mac_offline'
    ? FILES_TEXT.offline
    : e instanceof Error && e.message && !/^[a-z_]+$/.test(e.message)
      ? e.message
      : FILES_WORDING.notReady

/** A folder's listing state, only if it was really listed (a plain object also "has" `constructor`, `toString`, ...). */
export const dirAt = (dirs: Record<string, DirState>, path: string): DirState | undefined =>
  Object.hasOwn(dirs, path) ? dirs[path] : undefined

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

/** The rows the tree shows: open folders' contents under them; with a filter, the matches in every folder listed so far. */
export function treeRows(dirs: Record<string, DirState>, open: ReadonlySet<string>, filter: string): Row[] {
  const fold = (text: string) => text.normalize('NFC').toLowerCase()
  const f = fold(filter.trim())
  const walk = (dir: string, depth: number): Row[] => {
    const d = dirAt(dirs, dir)
    if (d?.state !== 'ok') return []
    const out: Row[] = []
    for (const e of d.listing.entries) {
      const path = join(dir, e.name)
      const row: Row = { path, name: e.name, kind: e.kind, depth, ...(e.size !== undefined ? { size: e.size } : {}) }
      const hit = !f || fold(e.name).includes(f)
      if (e.kind === 'file') {
        if (hit) out.push(row)
        continue
      }
      // a folder: with no filter, its contents when it is open; with one, it stays when it or anything listed under it matches
      const under = f || open.has(path) ? walk(path, depth + 1) : []
      if (!f || hit || under.length > 0) out.push(row, ...under)
    }
    return out
  }
  return walk('', 0)
}

/** Whether every folder in the tree has been listed, so a filter has looked in all of them. */
export const allListed = (dirs: Record<string, DirState>): boolean =>
  treeRows(dirs, new Set(Object.keys(dirs)), '').every((r) => r.kind === 'file' || dirAt(dirs, r.path)?.state === 'ok')

export function useFilesBrowser(threadId: string) {
  const files = useTalosClient().files
  const uploads = useFeature(FILES_PUT_FEATURE) !== 'off' && Boolean(files?.put)
  const [dirs, setDirs] = useState<Record<string, DirState>>({})
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [viewing, setViewing] = useState<Viewing | null>(null)
  const listSeq = useRef<Record<string, number>>({}) // the newest list request per folder: an older answer is dropped
  const want = useRef<string | null>(null) // the file asked for last: an older answer that arrives late is dropped
  const generation = useRef(0) // one per preview selection (and clear), so reopening the same file drops the older read too
  // Everything here belongs to one thread. The pane stays mounted when the thread changes, so it starts over then (in render,
  // so not even one frame shows the old thread's file), and an answer that comes back for the thread left behind is dropped.
  const current = useRef(threadId)
  current.current = threadId
  const [owner, setOwner] = useState(threadId)
  if (owner !== threadId) {
    setOwner(threadId)
    setDirs({})
    setOpen(new Set())
    setFilter('')
    setViewing(null)
    want.current = null
    listSeq.current = {}
    generation.current++
  }

  const load = useCallback(
    async (path: string, silent = false) => {
      if (!files || current.current !== threadId) return // a reload for a thread left behind (an upload that ended late)
      const seq = (listSeq.current[path] ?? 0) + 1
      listSeq.current[path] = seq
      const newest = () => current.current === threadId && listSeq.current[path] === seq
      if (!silent) setDirs((d) => ({ ...d, [path]: { state: 'loading' } }))
      try {
        const listing = await files.list(threadId, path)
        if (newest()) setDirs((d) => ({ ...d, [path]: { state: 'ok', listing } }))
      } catch (e) {
        // a quiet refresh that fails keeps the listing on screen
        if (newest() && !silent) setDirs((d) => ({ ...d, [path]: { state: 'error', message: say(e) } }))
      }
    },
    [files, threadId],
  )

  useEffect(() => {
    void load('')
  }, [load])

  // Another tab (or the agent) may have added files while this tab was in the background: coming back lists again, quietly,
  // so the rows, the open folders and the filter stay as they are.
  const dirsRef = useRef(dirs)
  dirsRef.current = dirs
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'hidden') return
      for (const [path, d] of Object.entries(dirsRef.current)) if (d.state === 'ok') void load(path, true)
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [load])

  const toggle = useCallback(
    (path: string) => {
      setOpen((o) => {
        const n = new Set(o)
        if (n.has(path)) n.delete(path)
        else n.add(path)
        return n
      })
      const d = dirAt(dirs, path)
      if (!d || d.state === 'error') void load(path)
    },
    [dirs, load],
  )

  /** Opens a folder in the tree along with every folder above it. */
  const reveal = useCallback(
    (path: string) => {
      const parts = path.split('/')
      const chain = parts.map((_, i) => parts.slice(0, i + 1).join('/'))
      setOpen((o) => new Set([...o, ...chain]))
      for (const c of chain) if (dirAt(dirs, c)?.state !== 'ok') void load(c)
    },
    [dirs, load],
  )

  const view = useCallback(
    async (path: string) => {
      if (!files) return
      want.current = path
      const mine = ++generation.current
      setViewing({ path, state: 'loading' })
      try {
        const file = await files.read(threadId, path, 0)
        if (generation.current !== mine || want.current !== path || current.current !== threadId) return
        setViewing({ path, state: 'ok', file, text: file.text ?? '', loadingMore: false })
      } catch (e) {
        if (generation.current === mine && want.current === path && current.current === threadId)
          setViewing({ path, state: 'error', message: say(e) })
      }
    },
    [files, threadId],
  )

  const clearView = useCallback(() => {
    want.current = null
    generation.current++
    setViewing(null)
  }, [])

  const more = useCallback(async () => {
    const v = viewing
    if (!files || v?.state !== 'ok' || v.file.nextOffset === null || v.loadingMore) return
    const mine = generation.current
    setViewing({ ...v, loadingMore: true, moreError: undefined })
    try {
      const next = await files.read(threadId, v.path, v.file.nextOffset)
      if (generation.current !== mine || want.current !== v.path || current.current !== threadId) return
      if (next.mtime !== v.file.mtime || next.size !== v.file.size) {
        // The file changed between the two reads. One that only grew (a log being written) keeps what was read, if the
        // chunks already shown still read the same; any other change never joins chunks of two versions: start over from the top.
        let keep = next.size > v.file.size
        let head: FilesFile | null = null
        if (keep) {
          const at = v.file.offset ?? 0
          const last = at > 0 ? await files.read(threadId, v.path, at) : null
          head = await files.read(threadId, v.path, 0)
          keep = v.text.startsWith(head.text ?? '') && (!last || v.text.endsWith(last.text ?? ''))
        }
        if (!keep) {
          const fresh = head ?? (await files.read(threadId, v.path, 0))
          if (generation.current !== mine || want.current !== v.path || current.current !== threadId) return
          setViewing({ path: v.path, state: 'ok', file: fresh, text: fresh.text ?? '', loadingMore: false })
          return
        }
        if (generation.current !== mine || want.current !== v.path || current.current !== threadId) return
      }
      setViewing({ ...v, file: next, text: v.text + (next.text ?? ''), loadingMore: false })
    } catch (e) {
      // what was read stays on screen; the failure is shown beside it and Show more asks for the same offset again
      if (generation.current === mine && want.current === v.path && current.current === threadId)
        setViewing({ ...v, loadingMore: false, moreError: say(e) })
    }
  }, [files, threadId, viewing])

  const rows = useMemo(() => treeRows(dirs, open, filter), [dirs, open, filter])
  const rootDir = dirs['']
  return {
    available: Boolean(files),
    root: rootDir?.state === 'ok' ? rootDir.listing.root : '',
    rootState: rootDir,
    dirs,
    open,
    rows,
    filter,
    setFilter,
    toggle,
    reveal,
    view,
    viewing,
    more,
    retry: () => void load(''),
    /** Lists a folder again (after an upload into it). */
    reload: (path: string) => void load(path),
    threadId,
    /** What the pane's title line says it does. */
    subtitle: uploads ? FILES_TEXT.subtitleUploads : FILES_TEXT.subtitle,
    clearView,
  }
}

export type FilesBrowser = ReturnType<typeof useFilesBrowser>

/** `/Users/you/…` or `/home/you/…` as `~/…`, for display. */
export function shortRoot(root: string): string {
  return root.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~')
}
