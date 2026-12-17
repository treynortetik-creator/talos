import { MediaId } from '@talos-app/protocol'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { isNativeShell } from '../../lib/native.ts'
import { isImeKey } from '../../ui/keys.ts'
import { Link } from '../../ui/link.tsx'
import { FrameOverlay } from '../../ui/SandboxedFrame.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { PinButton } from '../files/pins.tsx'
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
  timeoutMs,
}: {
  pdf: PDFDocumentProxy
  page: number
  name: string
  zoom: number
  full: boolean
  timeoutMs: number
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')

  useEffect(() => {
    const target = canvas.current
    if (!target) return
    let disposed = false
    let task: RenderTask | undefined
    const cancel = () => {
      disposed = true
      task?.cancel()
    }
    const timer = setTimeout(() => {
      setState('failed')
      cancel()
    }, timeoutMs)

    void (async () => {
      const { AnnotationMode } = await import('./pdfDocument.ts')
      const next = await pdf.getPage(page)
      if (disposed) return
      const { width, height } = next.getViewport({ scale: 1 })
      const viewport = next.getViewport({ scale: Math.min(1200 / width, 1600 / height) })
      target.width = Math.ceil(viewport.width)
      target.height = Math.ceil(viewport.height)
      task = next.render({ canvas: target, viewport, annotationMode: AnnotationMode.DISABLE })
      await task.promise
      if (!disposed) setState('ready')
    })()
      .catch(() => {
        if (!disposed) setState('failed')
      })
      .finally(() => clearTimeout(timer))

    return () => {
      clearTimeout(timer)
      cancel()
    }
  }, [pdf, page, timeoutMs])

  return (
    <>
      {state !== 'ready' && (
        <span role="status" className={status}>
          {state === 'loading' ? 'Loading page…' : 'This page could not be displayed.'}
        </span>
      )}
      <canvas
        ref={canvas}
        role="img"
        aria-label={`${name}, page ${page}`}
        className={full ? 'block h-auto max-w-none bg-white' : 'block h-auto max-h-80 max-w-full object-contain'}
        style={full ? { width: `${zoom}%` } : undefined}
        hidden={state !== 'ready'}
      />
    </>
  )
}

export function PdfPreview({ url, name, id, size = 0 }: { url: string; name: string; id?: string; size?: number }) {
  const standalone = id === undefined
  // The iPhone shell hands new windows to Safari, which has a separate sign-in.
  const linkTarget = isNativeShell() ? '_self' : '_blank'
  const [visibleRef, visible] = useInView('0px')
  const [requested, setRequested] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(100)
  const [pdf, setPdf] = useState<PDFDocumentProxy | 'failed'>()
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
    const timer = setTimeout(() => {
      setPdf('failed')
      dispose()
    }, timeoutMs)

    void import('./pdfDocument.ts')
      .then(async ({ openPdf }) => {
        if (disposed) return
        task = openPdf(url)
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
    }
  }, [load, timeoutMs, url])

  const full = standalone || expanded
  const pageNumber = full ? page : 1
  const preview =
    pdf && pdf !== 'failed' ? (
      <PdfPage key={pageNumber} pdf={pdf} page={pageNumber} name={name} zoom={zoom} full={full} timeoutMs={timeoutMs} />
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
        <div className="flex flex-wrap items-center justify-center gap-1 border-b border-line">
          <button type="button" className={control} disabled={page === 1} onClick={() => setPage(page - 1)}>
            Previous page
          </button>
          <span aria-live="polite">
            {page} / {pdf.numPages}
          </span>
          <button type="button" className={control} disabled={page === pdf.numPages} onClick={() => setPage(page + 1)}>
            Next page
          </button>
          <button type="button" className={control} disabled={zoom === 100} onClick={() => setZoom(zoom - 25)}>
            Zoom out
          </button>
          <button type="button" className={control} disabled={zoom === 200} onClick={() => setZoom(zoom + 25)}>
            Zoom in
          </button>
        </div>
      )}
      <ScrollRegion ref={pages} label={name} className="min-h-0 flex-1 overflow-auto p-2">
        <div className="mx-auto max-w-3xl">{preview}</div>
      </ScrollRegion>
    </>
  )

  if (standalone) {
    return (
      <section aria-label={name} className="flex min-h-0 flex-1 flex-col" onKeyDown={onPageKey}>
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
      {!expanded && (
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
          title={name}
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

function PdfViewerPage({ id }: { id: string }) {
  // The size from the link (the thread or Library knew it), else what an earlier probe of this file learned.
  const linked = Number(useSearchParams()[0].get('size'))
  const [learned, setLearned] = useState(0)
  const known = Math.max(Number.isSafeInteger(linked) && linked > 0 ? linked : 0, learned)
  const { state, retry, load, url, bytes } = useMediaGate({ media_id: id, size: known }, mediaUrl(id), undefined, false)
  useEffect(() => {
    if (bytes) setLearned(bytes)
  }, [bytes])
  return (
    <main className="flex h-dvh flex-col bg-surface">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2 px-3 py-1">
        <Link to="/" className={`${control} inline-flex items-center`}>
          Back to Talos
        </Link>
        <h1>PDF</h1>
        {state === 'ready' && (
          <a href={url} download className={`${control} inline-flex items-center`}>
            Download
          </a>
        )}
      </header>
      {state === 'ready' ? (
        <PdfPreview url={url} name="PDF" size={bytes} />
      ) : state === 'checking' ? (
        <p role="status" className={status}>
          Loading PDF…
        </p>
      ) : (
        <div className={status}>
          <MediaStatus what="PDF" state={state} onRetry={retry} onLoad={load} />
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
    <p role="status" className={status}>
      PDF unavailable
    </p>
  )
}
