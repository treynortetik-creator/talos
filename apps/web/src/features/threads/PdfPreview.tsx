import { MediaId } from '@talos-app/protocol'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { isNativeShell } from '../../lib/native.ts'
import { IconBack, IconChevron, IconMinus, IconPlus } from '../../ui/icons.tsx'
import { isImeKey } from '../../ui/keys.ts'
import { Link } from '../../ui/link.tsx'
import { FrameOverlay } from '../../ui/SandboxedFrame.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { PinButton } from '../files/pins.tsx'
import { DocumentSelection } from '../memory/AskAboutNote.tsx'
import { useFreeArea } from '../terminal/remote/viewport.ts'
import { CopyFile } from './CopyFile.tsx'
import { markPdf } from './pdfFind.ts'
import { iconControl, usePdfFind } from './usePdfFind.tsx'
import './pdfText.css'
import { FilePasswordPrompt } from './FilePasswordPrompt.tsx'
import { MediaStatus } from './MediaStatus.tsx'
import { AUTO_REHYDRATE_MAX_BYTES, fetchTimeoutFor, mediaUrl, pdfViewerUrl, useMediaGate } from './media.ts'
import { useInView } from './ShareButton.tsx'

const control = 'min-h-11 rounded-pill px-3 text-sm text-text hover:bg-surface-2 disabled:opacity-50'
const status = 'block p-3 text-sm text-text-2'

function PdfPage({
  pdf,
  page,
  name,
  zoom,
  full,
  fill,
  timeoutMs,
  query,
  active,
}: {
  pdf: PDFDocumentProxy
  page: number
  name: string
  zoom: number
  full: boolean
  fill: boolean
  timeoutMs: number
  query: string
  active: number
}) {
  const words = useRef<HTMLDivElement>(null)
  const [selectable, setSelectable] = useState(false)
  const [marks, setMarks] = useState<ReturnType<typeof markPdf>>()
  useEffect(() => {
    const next = selectable && query && words.current ? markPdf(words.current, query) : undefined
    setMarks(next)
    return next?.clear
  }, [selectable, query])
  useEffect(() => {
    marks?.select(active)
  }, [marks, active])
  const canvas = useRef<HTMLCanvasElement>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')

  useEffect(() => {
    const target = canvas.current
    if (!target) return
    let disposed = false
    let stopText: (() => void) | undefined
    let task: RenderTask | undefined
    let release: (() => void) | undefined
    const cancel = () => {
      disposed = true
      task?.cancel()
      stopText?.()
      release?.()
    }
    const timer = setTimeout(() => {
      setState('failed')
      cancel()
    }, timeoutMs)

    void (async () => {
      const reader = await import('./pdfDocument.ts')
      const next = await pdf.getPage(page)
      if (disposed) return
      release = () => next.cleanup?.()
      const { width, height } = next.getViewport({ scale: 1 })
      const viewport = next.getViewport({ scale: Math.min(1200 / width, 1600 / height) })
      target.width = Math.ceil(viewport.width)
      target.height = Math.ceil(viewport.height)
      task = next.render({ canvas: target, viewport, annotationMode: reader.AnnotationMode.DISABLE })
      await task.promise
      if (disposed) return
      setState('ready')
      // Text is optional. A scan or a damaged text layer still has a readable page.
      if (full && words.current) {
        try {
          stopText = reader.selectPageText(next, words.current, target, () => !disposed && setSelectable(true))
        } catch {}
      }
    })()
      .catch(() => {
        if (!disposed) setState('failed')
      })
      .finally(() => clearTimeout(timer))

    return () => {
      clearTimeout(timer)
      cancel()
    }
  }, [pdf, page, timeoutMs, full])

  return (
    <>
      {state !== 'ready' && (
        <span role="status" className={status}>
          {state === 'loading' ? 'Loading page…' : 'This page could not be displayed.'}
        </span>
      )}
      <div className={full ? 'relative overflow-hidden' : 'contents'} style={full ? { width: `${zoom}%` } : undefined}>
        <canvas
          ref={canvas}
          role="img"
          aria-label={`${name}, page ${page}`}
          className={
            full
              ? 'block h-auto w-full bg-white'
              : fill
                ? 'block h-auto w-full'
                : 'block h-auto max-h-80 max-w-full object-contain'
          }
          hidden={state !== 'ready'}
        />
        {full && <div ref={words} data-ask-document={name} data-ask-page={page} className="pdf-words" />}
      </div>
    </>
  )
}

export function PdfPreview({
  url,
  name,
  id,
  size = 0,
  fill = false,
}: {
  url: string | File
  name: string
  id?: string
  size?: number
  /** The page takes the box's whole width (Files); in a chat it keeps a height limit. */
  fill?: boolean
}) {
  const standalone = id === undefined
  // The iPhone shell hands new windows to Safari, which has a separate sign-in.
  const linkTarget = isNativeShell() ? '_self' : '_blank'
  const [visibleRef, visible] = useInView('0px')
  const [requested, setRequested] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(100)
  const [pdf, setPdf] = useState<PDFDocumentProxy | 'failed'>()
  const [locked, setLocked] = useState<{ wrong: boolean; unlock: (password: string) => void }>()
  const opener = useRef<HTMLButtonElement>(null)
  const pages = useRef<HTMLDivElement>(null)
  const load = standalone || requested || (visible && size <= AUTO_REHYDRATE_MAX_BYTES)
  const timeoutMs = fetchTimeoutFor(size)

  useEffect(() => {
    if (standalone && document.activeElement === document.body) pages.current?.focus()
  }, [standalone])

  useEffect(() => {
    if (!load) return
    let disposed = false
    let task: PDFDocumentLoadingTask | undefined
    const dispose = () => {
      disposed = true
      const loading = task
      task = undefined
      void loading?.destroy().catch(() => {})
    }
    const giveUp = () => {
      setPdf('failed')
      dispose()
    }
    let timer = setTimeout(giveUp, timeoutMs)

    void import('./pdfDocument.ts')
      .then(async ({ openPdf }) => {
        if (disposed) return
        const source = typeof url === 'string' ? url : new Uint8Array(await url.arrayBuffer())
        if (disposed) return
        task = openPdf(source, (wrong, unlock) => {
          if (disposed) return
          clearTimeout(timer) // no time limit while the password is typed
          setLocked({
            wrong,
            unlock: (password) => {
              setLocked(undefined)
              if (disposed) return
              timer = setTimeout(giveUp, timeoutMs)
              unlock(password)
            },
          })
        })
        const document = await task.promise
        if (!disposed) setPdf(document)
      })
      .catch(() => {
        if (!disposed) setPdf('failed')
      })
      .finally(() => clearTimeout(timer))

    return () => {
      clearTimeout(timer)
      dispose()
      setLocked(undefined)
    }
  }, [load, timeoutMs, url])

  const full = standalone || expanded
  const find = usePdfFind(full && pdf !== 'failed' ? pdf : undefined, setPage)
  const area = useFreeArea(expanded && !!find.bar)
  const pageNumber = full ? page : 1
  const preview =
    pdf && pdf !== 'failed' ? (
      <PdfPage
        key={pageNumber}
        pdf={pdf}
        page={pageNumber}
        name={name}
        zoom={zoom}
        full={full}
        fill={fill}
        timeoutMs={timeoutMs}
        query={full ? find.query : ''}
        active={find.page === page ? find.active : -1}
      />
    ) : locked ? (
      <FilePasswordPrompt
        incorrect={locked.wrong}
        onSubmit={(password) => {
          pages.current?.focus() // the field goes away: the arrow keys turn pages from here
          locked.unlock(password)
        }}
      />
    ) : (
      <span role={load ? 'status' : undefined} className={status}>
        {pdf === 'failed' ? 'Preview unavailable' : load ? 'Loading PDF…' : 'Preview PDF'}
      </span>
    )

  function onPageKey(e: KeyboardEvent) {
    if (!pdf || pdf === 'failed' || e.defaultPrevented || isImeKey(e.nativeEvent)) return
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest('input, textarea, select')))
      return

    const next = e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown'
    const previous = e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp'
    if (!next && !previous) return
    e.preventDefault()
    setPage((current) => (next ? Math.min(current + 1, pdf.numPages) : Math.max(current - 1, 1)))
  }

  const viewer = (
    <>
      {pdf && pdf !== 'failed' && (
        <div className="flex shrink-0 items-center justify-center border-b border-line text-sm tabular-nums">
          <button
            type="button"
            aria-label="Previous page"
            title="Previous page"
            className={iconControl}
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            <IconBack />
          </button>
          <span aria-live="polite" className="whitespace-nowrap">
            {page} / {pdf.numPages}
          </span>
          <button
            type="button"
            aria-label="Next page"
            title="Next page"
            className={iconControl}
            disabled={page === pdf.numPages}
            onClick={() => setPage(page + 1)}
          >
            <IconChevron />
          </button>
          <button
            type="button"
            aria-label="Zoom out"
            title="Zoom out"
            className={iconControl}
            disabled={zoom === 100}
            onClick={() => setZoom(zoom - 25)}
          >
            <IconMinus />
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            title="Zoom in"
            className={iconControl}
            disabled={zoom === 200}
            onClick={() => setZoom(zoom + 25)}
          >
            <IconPlus />
          </button>
          {find.toggle}
        </div>
      )}
      {find.bar}
      <ScrollRegion ref={pages} label={name} className="min-h-0 flex-1 overflow-auto p-2">
        <div className="mx-auto max-w-3xl">{preview}</div>
      </ScrollRegion>
    </>
  )

  if (standalone) {
    return (
      <section aria-label={name} className="flex min-h-0 flex-1 flex-col" onKeyDown={onPageKey}>
        {typeof url === 'string' && <DocumentSelection listRef={pages} key={page} />}
        {viewer}
      </section>
    )
  }
  const link = pdfViewerUrl(id, size)
  return (
    <section
      ref={visibleRef}
      aria-label={name}
      onKeyDown={expanded ? onPageKey : undefined}
      className="mb-2 w-full max-w-md rounded-card border border-line bg-surface"
    >
      {!expanded && locked && preview}
      {!expanded && !locked && (
        <button
          ref={opener}
          type="button"
          aria-label={`Expand ${name}`}
          className="block min-h-11 w-full cursor-zoom-in"
          onClick={() => {
            setRequested(true)
            setExpanded(true)
          }}
        >
          {preview}
        </button>
      )}
      <div className="flex flex-wrap gap-1 px-1">
        <a href={link} target={linkTarget} rel="noopener noreferrer" className={`${control} inline-flex items-center`}>
          Open in new tab
        </a>
        <PinButton
          target={{ id, kind: 'file', title: name, mime: 'application/pdf', size }}
          className={`${control} inline-flex items-center`}
        />
      </div>
      {expanded && (
        <FrameOverlay
          action={<CopyFile att={{ media_id: id, name, mime: 'application/pdf' }} />}
          title={name}
          style={area ?? undefined}
          onClose={() => {
            setExpanded(false)
            requestAnimationFrame(() => opener.current?.focus())
          }}
          link={link}
          linkTarget={linkTarget}
          includePage
        >
          {viewer}
        </FrameOverlay>
      )}
    </section>
  )
}

/** The bar of the full page viewer. `url` is the file to download, once it is there. */
function PdfBar({ name, url, id }: { name: string; url?: string; id?: string }) {
  return (
    <header className="flex flex-wrap items-center gap-2 border-b border-line bg-surface-2 px-3 py-1">
      <Link to="/" className={`${control} inline-flex shrink-0 items-center`}>
        Back to Talos
      </Link>
      <h1 title={name} className="min-w-0 flex-1 basis-32 truncate text-center">
        {name}
      </h1>
      {url && id && <CopyFile att={{ media_id: id, name, mime: 'application/pdf' }} />}
      {url && (
        <a href={url} download className={`${control} inline-flex shrink-0 items-center`}>
          Download
        </a>
      )}
    </header>
  )
}

function PdfViewerPage({ id }: { id: string }) {
  const area = useFreeArea(true)
  // The size from the link (the thread or Library knew it), else what an earlier probe of this file learned.
  const linked = Number(useSearchParams()[0].get('size'))
  const [learned, setLearned] = useState(0)
  const known = Math.max(Number.isSafeInteger(linked) && linked > 0 ? linked : 0, learned)
  const {
    state,
    relayFull,
    retry,
    load,
    url,
    bytes,
    name = 'PDF',
  } = useMediaGate({ media_id: id, size: known }, mediaUrl(id), undefined, false)
  useEffect(() => {
    if (bytes) setLearned(bytes)
  }, [bytes])
  return (
    <main
      style={area ? { position: 'fixed', width: '100%', ...area } : undefined}
      className="flex h-dvh flex-col bg-surface"
    >
      <PdfBar id={id} name={name} url={state === 'ready' ? url : undefined} />
      {state === 'ready' ? (
        <PdfPreview url={url} name={name} size={bytes} />
      ) : state === 'checking' ? (
        <p role="status" className={status}>
          Loading PDF…
        </p>
      ) : (
        <div className={status}>
          <MediaStatus what="PDF" relayFull={relayFull} state={state} onRetry={retry} onLoad={load} />
        </div>
      )}
    </main>
  )
}

export function PdfRoute() {
  const id = MediaId.safeParse(useParams().id)
  return id.success ? (
    <PdfViewerPage key={id.data} id={id.data} />
  ) : (
    <main className="flex h-dvh flex-col bg-surface">
      <PdfBar name="PDF" />
      <p role="status" className={status}>
        PDF unavailable
      </p>
    </main>
  )
}
