// Ported from t3code apps/web/src/components/files/BinaryViewer.tsx, commit 6e864a17b24898fb91aee5dcb0ef145659c26111, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Also from there: compareArchiveRows and formatArchiveModifiedDate of binaryPreviewProtocol.ts.
//
// What is inside a ZIP: a table of names, sizes and dates, with folders to step into. The Mac sends the list only
// (apps/bridge/src/files/zip-directory.ts), so a file in it is a row to read, not one to open.
import type { FilesZipEntryT } from '@talos-app/protocol'
import { useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { formatBytes } from '../../lib/format.ts'
import { IconBack, IconChevron, IconFile } from '../../ui/icons.tsx'
import { FILES_TEXT } from './useFilesBrowser.ts'

type ZipRow = { key: string; path: string; dir: boolean; size: number; modified: string | null }

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const compareRows = (a: ZipRow, b: ZipRow) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : collator.compare(a.path, b.path))

/** ZIP times have no zone; formatting them in UTC keeps their calendar date. */
const dateText = (modified: string | null) =>
  modified ? new Date(`${modified}Z`).toLocaleDateString(undefined, { timeZone: 'UTC' }) : ''

/** The rows directly in `folder` ('' or a path ending in '/'): a folder is there when it, or anything under it, is listed. */
function rowsIn(entries: readonly FilesZipEntryT[], folder: string): ZipRow[] {
  const children = new Map<string, ZipRow>()
  entries.forEach((item, i) => {
    if (!item.path.startsWith(folder)) return
    const rest = item.path.slice(folder.length)
    if (!rest) return
    const slash = rest.indexOf('/')
    const path = slash < 0 ? item.path : `${folder}${rest.slice(0, slash)}`
    const dir = slash >= 0 || item.dir
    const own = slash < 0 ? item.modified : null
    // a ZIP may hold one name twice: each file keeps its own row
    const key = dir ? `d:${path}` : `f:${i}`
    const previous = children.get(key)
    if (previous) {
      previous.size += item.size
      previous.modified = own ?? previous.modified
    } else children.set(key, { key, path, dir, size: item.size, modified: own })
  })
  return [...children.values()].sort(compareRows)
}

export function ZipView({ entries, more }: { entries: readonly FilesZipEntryT[]; more: number }) {
  const [folder, setFolder] = useState('')
  const back = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const go = (next: string) => {
    flushSync(() => setFolder(next))
    // the pressed row is gone, and Back is off at the top: keep the keyboard in the table
    if (next) back.current?.focus({ preventScroll: true })
    else list.current?.focus({ preventScroll: true })
  }
  const rows = rowsIn(entries, folder)
  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex min-h-11 items-center gap-2 border-b border-line text-xs">
        <button
          ref={back}
          type="button"
          aria-label={FILES_TEXT.zipUp}
          title={FILES_TEXT.zipUp}
          disabled={!folder}
          onClick={() => go(folder.replace(/[^/]+\/$/, ''))}
          className="grid size-11 shrink-0 place-items-center rounded-pill text-text-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-40"
        >
          <IconBack width={16} height={16} aria-hidden="true" />
        </button>
        <span className="min-w-0 flex-1 truncate text-text" title={folder || undefined}>
          {folder ? folder.slice(0, -1).split('/').join(' › ') : FILES_TEXT.zipTop}
        </span>
      </div>
      <div ref={list} tabIndex={-1} className="outline-none">
        {rows.length > 0 ? (
          <table
            aria-label={FILES_TEXT.zipTable}
            className="w-full table-fixed border-separate border-spacing-0 text-xs"
          >
            <thead className="text-text-3">
              <tr>
                <th scope="col" className="px-2 py-2 text-left font-normal">
                  Name
                </th>
                <th scope="col" className="w-18 px-2 py-2 text-right font-normal">
                  Size
                </th>
                <th scope="col" className="w-24 px-2 py-2 text-right font-normal">
                  Modified
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => {
                const name = item.path.slice(folder.length)
                return (
                  <tr key={item.key} className="hover:bg-surface-2">
                    <td className="border-b border-line p-0 text-text">
                      {item.dir ? (
                        <button
                          type="button"
                          onClick={() => go(`${item.path}/`)}
                          title={name}
                          className="flex min-h-11 w-full items-center gap-2 px-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                        >
                          <IconChevron width={14} height={14} aria-hidden="true" className="shrink-0 text-text-3" />
                          <span className="truncate">{name}</span>
                        </button>
                      ) : (
                        <span title={name} className="flex min-h-11 items-center gap-2 px-2">
                          <IconFile width={14} height={14} aria-hidden="true" className="shrink-0 text-text-3" />
                          <span className="truncate">{name}</span>
                        </span>
                      )}
                    </td>
                    <td className="border-b border-line px-2 text-right whitespace-nowrap text-text-2 tabular-nums">
                      {/* with some files not listed, a folder's total would be too low */}
                      {item.dir && more > 0 ? '' : formatBytes(item.size)}
                    </td>
                    <td className="border-b border-line px-2 text-right whitespace-nowrap text-text-2">
                      {dateText(item.modified)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        ) : (
          <p className="m-0 p-2 text-text-2">{folder ? FILES_TEXT.empty : FILES_TEXT.zipEmpty}</p>
        )}
      </div>
      {more > 0 && <p className="m-0 px-2 py-2 text-xs text-text-3">{FILES_TEXT.moreCount(more)}</p>}
      {rows.length > 0 && <p className="m-0 px-2 py-2 text-xs text-text-2">{FILES_TEXT.zipHow}</p>}
    </div>
  )
}
