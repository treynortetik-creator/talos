// Ported from t3code apps/web/src/components/files/OfficeViewer.tsx and OfficeFilePreview.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// A Word, Excel or PowerPoint file inside Files, read-only: a bar to move between sheets or slides, one line on what may differ
// from the original, and the content in the app's own type and colours. The file is read in this page (office/), nothing in it runs,
// and nothing outside it is fetched. A big file waits for a press.
import { FILES_OFFICE_MAX } from '@talos-app/protocol'
import { createElement, type ReactNode, useEffect, useState } from 'react'
import { formatBytes } from '../../lib/format.ts'
import { cn } from '../../ui/cn.ts'
import { IconChevron } from '../../ui/icons.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { AUTO_REHYDRATE_MAX_BYTES, fetchTimeoutFor } from '../threads/media.ts'
import type { Block, Page, Run } from './office/pages.ts'
import type { OfficeDocument } from './office/readOffice.ts'
import type { CellText, Sheet } from './office/sheet.ts'

export const OFFICE_PREVIEW_TEXT = {
  large: (size: string) => `This is a large file (${size}). Opening it may take a moment.`,
  open: 'Open anyway',
  loading: 'Loading…',
  none: 'No preview for this file',
  onMac: 'Open it on your Mac to see it.',
  unread: "Talos couldn't read this file.",
  fetchFailed: "Couldn't load this file. Check your connection and try again.",
  retry: 'Try again',
  pagesNote: 'Text, tables and pictures only. The layout may differ from the original, and charts are not shown.',
  sheetNote: 'Cell values only. Charts, pictures and formatting are not shown.',
  cutPages: 'Only the first part is shown. Open it on your Mac to see the rest.',
  cutSheet:
    'Only part of this sheet is shown. Very big sheets and very long text are cut short. Open it on your Mac to see the rest.',
  formulas: 'A cell that starts with = is a formula with no saved answer yet.',
  emptySheet: 'This sheet is empty.',
  farSheet: 'This sheet has nothing in its first 500 rows and 50 columns. Open it on your Mac to see it.',
  hiddenCells: (rows: boolean, columns: boolean) =>
    `Hidden ${[rows && 'rows', columns && 'columns'].filter(Boolean).join(' and ')} in this sheet are not shown.`,
  hiddenSheet: 'Everything in this sheet is hidden. Open it on your Mac to see it.',
  hiddenShapes: 'This slide has hidden items that are not shown.',
  emptyPage: 'This document has no text, tables or pictures to show.',
  emptySlide: 'This slide has no text, tables or pictures to show.',
  hidden: (n: number, what: 'sheet' | 'slide') =>
    n === 1 ? `1 hidden ${what} is not shown.` : `${n} hidden ${what}s are not shown.`,
  noPicture: 'Picture not shown',
  missing: { chart: 'Chart not shown', diagram: 'Diagram not shown', object: 'Object not shown' },
  sheet: 'Sheet',
} as const
const T = OFFICE_PREVIEW_TEXT

const note = 'm-0 text-xs text-text-2'
const button =
  'min-h-11 rounded-pill border border-line px-3 text-sm font-medium text-text hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus'

type Failure = { message: string; retry: boolean }

export function OfficePreview({ url, name, size }: { url: string | File; name: string; size: number }) {
  const [agreed, setAgreed] = useState(size <= AUTO_REHYDRATE_MAX_BYTES)
  const [attempt, setAttempt] = useState(0)
  const [doc, setDoc] = useState<OfficeDocument>()
  const [failure, setFailure] = useState<Failure>()

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` loads it again
  useEffect(() => {
    if (!agreed) return
    setFailure(undefined)
    const ac = new AbortController()
    let left = false
    const timer = setTimeout(() => ac.abort(), fetchTimeoutFor(size))
    void (async () => {
      let read: typeof import('./office/readOffice.ts')
      let zip: typeof import('./office/zip.ts')
      let bytes: Uint8Array<ArrayBuffer>
      try {
        ;[read, zip] = await Promise.all([import('./office/readOffice.ts'), import('./office/zip.ts')])
        if (left) return
        const res =
          typeof url === 'string'
            ? await fetch(url, { credentials: 'same-origin', signal: ac.signal })
            : new Response(url)
        if (!res.ok || !res.body) throw new Error('not loaded')
        bytes = (await zip.readAll(res.body, FILES_OFFICE_MAX)).bytes
      } catch {
        if (!left) setFailure({ message: typeof url === 'string' ? T.fetchFailed : T.unread, retry: true })
        return
      } finally {
        clearTimeout(timer)
      }
      try {
        if (left) return
        const opened = await read.openOffice(bytes)
        if (!left) setDoc(opened)
      } catch (e) {
        if (!left) setFailure({ message: e instanceof zip.OfficeError ? e.message : T.unread, retry: false })
      }
    })()
    return () => {
      left = true
      clearTimeout(timer)
      ac.abort()
    }
  }, [agreed, attempt, url, size])

  if (!agreed)
    return (
      <div className="flex flex-col items-start gap-2 text-text-2">
        <p className="m-0">{T.large(formatBytes(size))}</p>
        <button type="button" className={button} onClick={() => setAgreed(true)}>
          {T.open}
        </button>
      </div>
    )
  if (failure) return <Failed failure={failure} onRetry={failure.retry ? () => setAttempt((n) => n + 1) : undefined} />
  if (!doc)
    return (
      <p role="status" className="m-0 text-text-2">
        {T.loading}
      </p>
    )
  return (
    <section aria-label={name} className="flex flex-col gap-2">
      {doc.kind === 'word' ? (
        <>
          <p className={note}>{T.pagesNote}</p>
          <PageView page={doc.page} doc={doc} empty={T.emptyPage} />
        </>
      ) : (
        <Parts doc={doc} name={name} />
      )}
    </section>
  )
}

function Failed({ failure, onRetry }: { failure: Failure; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-start gap-2 text-text-2">
      {onRetry ? (
        <>
          <p className="m-0">{failure.message}</p>
          <button type="button" className={button} onClick={onRetry}>
            {T.retry}
          </button>
        </>
      ) : (
        <>
          <p className="m-0 font-medium text-text">{T.none}</p>
          <p className="m-0">
            {failure.message} {T.onMac}
          </p>
        </>
      )}
    </div>
  )
}

type Many = Extract<OfficeDocument, { kind: 'sheets' | 'slides' }>
type Part = { sheet: Sheet } | { page: Page } | { failure: Failure }

/** The sheets of a workbook or the slides of a deck, one at a time, each read when it is picked. */
function Parts({ doc, name }: { doc: Many; name: string }) {
  const [index, setIndex] = useState(0)
  const [shown, setShown] = useState<{ index: number; part: Part }>()
  const count = doc.kind === 'sheets' ? doc.names.length : doc.count
  useEffect(() => {
    let left = false
    if (count === 0) return
    const read: Promise<Part> =
      doc.kind === 'sheets'
        ? doc.sheet(index).then((sheet) => ({ sheet }))
        : doc.slide(index).then((page) => ({ page }))
    void read
      .catch(async (e): Promise<Part> => {
        const { OfficeError } = await import('./office/zip.ts')
        return { failure: { message: e instanceof OfficeError ? e.message : T.unread, retry: false } }
      })
      .then((part) => {
        if (!left) setShown({ index, part })
      })
    return () => {
      left = true
    }
  }, [doc, index, count])

  const what = doc.kind === 'sheets' ? 'sheet' : 'slide'
  const step = (by: number, label: string, flip: boolean) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={index + by < 0 || index + by >= count}
      onClick={() => setIndex(index + by)}
      className="grid size-11 shrink-0 place-items-center rounded-pill text-text hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
    >
      <IconChevron className={cn('size-4', flip && 'rotate-180')} />
    </button>
  )
  const part = shown?.index === index ? shown.part : null
  return (
    <>
      <div className="flex items-center gap-2 border-b border-line">
        {step(-1, `Previous ${what}`, true)}
        <div className="min-w-0 flex-1 text-center text-sm">
          {count === 0 ? (
            `No ${what}s`
          ) : doc.kind === 'sheets' ? (
            <select
              aria-label={T.sheet}
              value={index}
              onChange={(e) => setIndex(Number(e.target.value))}
              className="min-h-11 max-w-full rounded-button border border-line bg-surface px-2 text-text sm:min-h-8"
            >
              {doc.names.map((n, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: sheets are positional
                <option key={i} value={i}>
                  {n || `Sheet ${i + 1}`}
                </option>
              ))}
            </select>
          ) : (
            <span aria-live="polite" className="tabular-nums">
              {`Slide ${index + 1} of ${count}`}
            </span>
          )}
        </div>
        {step(1, `Next ${what}`, false)}
      </div>
      {doc.hidden > 0 && <p className={note}>{T.hidden(doc.hidden, what)}</p>}
      {count === 0 ? null : !part ? (
        <p role="status" className="m-0 text-text-2">
          {T.loading}
        </p>
      ) : 'failure' in part ? (
        <Failed failure={part.failure} />
      ) : 'sheet' in part ? (
        <SheetView
          key={index}
          sheet={part.sheet}
          label={`${name}, ${(doc.kind === 'sheets' && doc.names[index]) || ''}`}
        />
      ) : (
        <>
          <p className={note}>{T.pagesNote}</p>
          <div className="rounded-card border border-line bg-surface p-4">
            <PageView key={index} page={part.page} doc={doc} empty={T.emptySlide} />
          </div>
        </>
      )}
    </>
  )
}

/** A, B, C over the columns and 1, 2, 3 beside the rows, as in Excel. */
function SheetView({ sheet, label }: { sheet: Sheet; label: string }) {
  const letters = sheet.columns.map(columnLetter)
  const { rows, columns } = sheet.hidden
  const head = 'border-line bg-surface-2 px-2 py-1 text-center text-xs font-normal text-text-2'
  return (
    <>
      <p className={note}>
        {T.sheetNote}
        {(rows || columns) && ` ${T.hiddenCells(rows, columns)}`}
        {sheet.formulas && ` ${T.formulas}`}
      </p>
      {sheet.rows.length === 0 ? (
        <p className="m-0 text-text-2">{sheet.cut ? T.farSheet : rows || columns ? T.hiddenSheet : T.emptySheet}</p>
      ) : (
        <>
          <ScrollRegion label={label} className="max-h-[70vh] overflow-auto border border-line bg-surface">
            <table className="w-max min-w-full border-separate border-spacing-0 text-left text-sm text-text">
              <thead>
                <tr>
                  <td className={cn(head, 'sticky top-0 left-0 z-20 border-r border-b')} />
                  {letters.map((l) => (
                    <th key={l} scope="col" className={cn(head, 'sticky top-0 z-10 border-r border-b')}>
                      {l}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sheet.rows.map((row) => (
                  <tr key={row.number}>
                    <th scope="row" className={cn(head, 'sticky left-0 border-r border-b tabular-nums')}>
                      {row.number}
                    </th>
                    {letters.map((l, x) => (
                      <td
                        key={l}
                        className="max-w-80 whitespace-pre-wrap break-words border-r border-b border-line px-2 py-1"
                      >
                        <CellView cell={row.cells[x]} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
          {sheet.cut && <p className={note}>{T.cutSheet}</p>}
        </>
      )}
    </>
  )
}

function CellView({ cell }: { cell: CellText | undefined }) {
  return typeof cell === 'object' ? <Runs runs={cell} /> : cell
}

/** Text in its own look. Raised, lowered and struck-out text keeps it: without it a number or a price reads wrong. */
function Runs({ runs }: { runs: Run[] }) {
  return runs.map((r, k) => {
    let text: ReactNode = r.text
    if (r.sup) text = <sup>{text}</sup>
    if (r.sub) text = <sub>{text}</sub>
    if (r.strike) text = <s>{text}</s>
    return (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: runs are positional
        key={k}
        className={cn(r.bold && 'font-semibold', r.italic && 'italic', r.underline && 'underline') || undefined}
      >
        {text}
      </span>
    )
  })
}

function columnLetter(i: number): string {
  return i < 26 ? String.fromCharCode(65 + i) : columnLetter(Math.floor(i / 26) - 1) + columnLetter(i % 26)
}

function PageView({ page, doc, empty }: { page: Page; doc: OfficeDocument; empty: string }) {
  return (
    <>
      {page.blocks.length === 0 ? (
        <p className="m-0 text-text-2">{empty}</p>
      ) : (
        <div className="max-w-[72ch] text-sm text-text [overflow-wrap:anywhere]">
          <Blocks blocks={page.blocks} doc={doc} />
        </div>
      )}
      {page.hidden && <p className={note}>{T.hiddenShapes}</p>}
      {page.cut && <p className={note}>{T.cutPages}</p>}
    </>
  )
}

const HEADINGS = ['', 'text-xl', 'text-lg', 'text-base'] as const

function Blocks({ blocks, doc }: { blocks: Block[]; doc: OfficeDocument }): ReactNode {
  return blocks.map((b, i) => {
    if (b.type === 'picture')
      // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
      return <Picture key={i} part={b.part} alt={b.alt} doc={doc} />
    if (b.type === 'missing')
      // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
      return <NotShown key={i} what={T.missing[b.what]} alt={b.alt} />
    if (b.type === 'table')
      return (
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
        <div key={i} className="my-2 overflow-x-auto">
          <table className="border-collapse text-left">
            <tbody>
              {b.rows.map((row, y) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
                <tr key={y}>
                  {row.map((c, x) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                    <td key={x} colSpan={c.span} className="min-w-16 border border-line px-2 py-1 align-top">
                      <Blocks blocks={c.blocks} doc={doc} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    const runs = <Runs runs={b.runs} />
    if (b.heading > 0) {
      const H = `h${Math.min(b.heading + 2, 6)}` as 'h3'
      return (
        <H
          // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
          key={i}
          className={cn('mt-4 mb-2 whitespace-pre-wrap font-semibold first:mt-0', HEADINGS[b.heading] ?? 'text-sm')}
        >
          {b.marker && `${b.marker} `}
          {runs}
        </H>
      )
    }
    return (
      <p
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional
        key={i}
        className="my-1.5 flex whitespace-pre-wrap"
        style={b.marker ? { paddingLeft: `${b.indent * 1.25}rem` } : undefined}
      >
        {b.marker && <span className="min-w-6 shrink-0 pr-1">{b.marker}</span>}
        <span className="min-w-0">{runs}</span>
      </p>
    )
  })
}

function NotShown({ what, alt }: { what: string; alt: string }) {
  return (
    <p className="my-2 rounded-button border border-line p-2 text-xs text-text-2">
      {what}
      {alt && `: ${alt}`}
    </p>
  )
}

function Picture({ part, alt, doc }: { part: string | null; alt: string; doc: OfficeDocument }) {
  const [src, setSrc] = useState<string | 'none'>()
  useEffect(() => {
    let left = false
    let made: string | undefined
    void (part === null ? Promise.resolve(null) : doc.picture(part).catch(() => null)).then((blob) => {
      if (left) return
      made = blob ? URL.createObjectURL(blob) : undefined
      setSrc(made ?? 'none')
    })
    return () => {
      left = true
      if (made) URL.revokeObjectURL(made)
    }
  }, [part, doc])
  if (src === undefined) return null
  if (src === 'none') return <NotShown what={T.noPicture} alt={alt} />
  return createElement('img', {
    src,
    alt,
    onError: () => setSrc('none'),
    className: 'my-2 max-h-[70vh] max-w-full rounded-button',
  })
}
