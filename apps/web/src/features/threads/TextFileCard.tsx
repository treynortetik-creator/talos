// A common text file (.txt .log .csv .json ...) in a reply, drawn like a Markdown file: a card with the first 200 lines inline, Copy all,
// Download and an Expand that takes the whole viewport (isTextAtt, markdownDoc.ts, decides). The text is only ever drawn as text nodes.
// A .csv that reads plainly is a small table; anything else is monospace.
import type { AttachmentRefT } from '@talos-app/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IconArrowDown, IconClose, IconCopy, IconExpand } from '../../ui/icons.tsx'
import { OVERLAY_BOX_CLASS, useFrameOverlay } from '../../ui/SandboxedFrame.tsx'
import { MediaStatus } from './MediaStatus.tsx'
import { mediaHref, mediaUrl, removedAfterDays, useMediaGate } from './media.ts'
import { safeFileName } from './shareAttachment.ts'
import {
  cutText,
  looksBinary,
  parseCsv,
  TEXT,
  TEXT_EXPAND_BYTES,
  TEXT_FETCH_BYTES,
  TEXT_LARGE_BYTES,
} from './textFile.ts'

const BUTTON =
  'flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-pill px-2 text-text-2 hover:text-text disabled:opacity-50'
const PRE = 'm-0 whitespace-pre font-mono text-sm text-text'
const BOX = 'overflow-auto bg-surface p-3'

function CsvTable({ rows }: { rows: string[][] }) {
  const [head = [], ...body] = rows
  return (
    <div className="max-h-80 overflow-auto bg-surface">
      <table className="w-max min-w-full border-collapse text-left text-sm text-text" data-testid="text-table">
        <thead>
          <tr>
            {head.map((h, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
              <th key={i} className="whitespace-pre border-b border-line bg-surface-2 px-3 py-1 font-semibold">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((r, y) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are positional
            <tr key={y}>
              {r.map((c, x) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: cells are positional
                <td key={x} className="whitespace-pre border-b border-line px-3 py-1">
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

type Preview = { phase: 'loading' | 'failed' | 'binary' | 'large' } | { phase: 'text'; text: string; partial: boolean }

const fetchInit = (signal?: AbortSignal): RequestInit => ({ credentials: 'same-origin', ...(signal ? { signal } : {}) })

/**
 * The start of the file, never the whole of it: a Range request for the first TEXT_FETCH_BYTES (the relay answers 206 with
 * Content-Range). A relay that sends everything anyway is read only when the file is small (att.size); above TEXT_LARGE_BYTES
 * the body is dropped unread. The NUL check runs on these first bytes.
 */
function usePreview(url: string, enabled: boolean, size: number) {
  const [p, setP] = useState<Preview>({ phase: 'loading' })
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-runs the read
  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    setP({ phase: 'loading' })
    void (async () => {
      const r = await fetch(url, { ...fetchInit(ac.signal), headers: { Range: `bytes=0-${TEXT_FETCH_BYTES - 1}` } })
      // an empty file has no byte 0 to start a range at: the relay answers 416, and there is simply nothing to show
      if (r.status === 416 && size === 0) return setP({ phase: 'text', text: '', partial: false })
      if (!r.ok) throw new Error(String(r.status))
      if (r.status !== 206 && size > TEXT_LARGE_BYTES) {
        void r.body?.cancel()
        setP({ phase: 'large' })
        return
      }
      const bytes = new Uint8Array(await r.arrayBuffer())
      if (looksBinary(bytes)) return setP({ phase: 'binary' })
      const total = Number(/\/(\d+)$/.exec(r.headers.get('content-range') ?? '')?.[1])
      const partial =
        r.status === 206 && (Number.isFinite(total) ? total > bytes.length : bytes.length >= TEXT_FETCH_BYTES)
      // `stream` keeps a multi-byte character the cut fell inside from showing as a broken one
      setP({ phase: 'text', text: new TextDecoder().decode(bytes, { stream: partial }), partial })
    })().catch(() => {
      if (!ac.signal.aborted) setP({ phase: 'failed' })
    })
    return () => ac.abort()
  }, [url, enabled, size, attempt])
  return { p, retry: () => setAttempt((a) => a + 1) }
}

function TextFullscreen({
  att,
  load,
  onClose,
}: {
  att: AttachmentRefT
  load: () => Promise<string>
  onClose: () => void
}) {
  const [text, setText] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    load().then(
      (t) => live && setText(t),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [load])
  const capped = text !== null && text.length > TEXT_EXPAND_BYTES
  const box = useRef<HTMLDivElement>(null)
  const closeBtn = useRef<HTMLButtonElement>(null)
  const onKeyDown = useFrameOverlay({ active: true, onClose, boxRef: box, barRef: box, closeRef: closeBtn })
  return (
    <div
      ref={box}
      role="dialog"
      aria-modal="true"
      aria-label={att.name}
      onKeyDown={onKeyDown}
      className={OVERLAY_BOX_CLASS}
    >
      <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-3 py-1 font-mono text-xs text-text-2">
        <span className="min-w-0 flex-1 truncate">{att.name}</span>
        <button
          ref={closeBtn}
          type="button"
          aria-label={TEXT.close}
          title={TEXT.close}
          onClick={onClose}
          className="grid size-11 shrink-0 place-items-center rounded-pill text-text hover:bg-surface"
        >
          <IconClose width={22} height={22} />
        </button>
      </div>
      <section
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box the keyboard can reach and scroll
        tabIndex={0}
        aria-label={TEXT.region(att.name)}
        className={`${BOX} min-h-0 flex-1`}
      >
        {text === null ? (
          <p role={failed ? 'alert' : 'status'} className="m-0 text-sm text-text-2">
            {failed ? TEXT.failed(att.name) : TEXT.loadingAll}
          </p>
        ) : (
          <pre className={PRE}>{capped ? text.slice(0, TEXT_EXPAND_BYTES) : text}</pre>
        )}
      </section>
      {capped && <p className="m-0 border-t border-line px-3 py-1 text-xs text-text-2">{TEXT.cutExpand}</p>}
    </div>
  )
}

/** `fallback` is drawn instead of the card when the bytes turn out not to be text (a binary file with a text name). */
export function TextFileCard({ att, fallback }: { att: AttachmentRefT; fallback: React.ReactNode }) {
  const { state, retry, load, url } = useMediaGate(att, mediaUrl(att.media_id))
  const { p, retry: retryDoc } = usePreview(url, state === 'ready', att.size)
  const [open, setOpen] = useState(false)
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null)
  const expandRef = useRef<HTMLButtonElement>(null)
  const full = useRef<Promise<string> | null>(null)
  const loaded = useRef<string | null>(null)
  const ready = state === 'ready' && (p.phase === 'text' || p.phase === 'large')
  const cut = useMemo(() => (p.phase === 'text' ? cutText(p.text, p.partial) : null), [p])
  const csv = useMemo(
    () => (cut && /\.csv$/i.test(att.name) && cut.cut === null ? parseCsv(cut.text) : null),
    [cut, att.name],
  )
  // The whole file, fetched only when Expand or Copy all is pressed (the start already read is the whole of a small file).
  const loadFull = useCallback((): Promise<string> => {
    if (p.phase === 'text' && !p.partial) return Promise.resolve(p.text)
    full.current ??= fetch(url, fetchInit())
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => {
        loaded.current = t
        return t
      })
      .catch((e) => {
        full.current = null
        throw e
      })
    return full.current
  }, [p, url])
  const close = useCallback(() => {
    setOpen(false)
    full.current = null
    loaded.current = null
    requestAnimationFrame(() => expandRef.current?.focus())
  }, [])
  useEffect(() => {
    if (!copy) return
    const t = setTimeout(() => setCopy(null), 2000)
    return () => clearTimeout(t)
  }, [copy])
  const copyAll = async () => {
    try {
      // Safari and WKWebView refuse a clipboard write that follows an await on the click. When the whole text is not here yet,
      // the write starts inside the click with a promise for the text (ClipboardItem); without ClipboardItem we await, then write.
      const now = p.phase === 'text' && !p.partial ? p.text : loaded.current
      if (now !== null) await navigator.clipboard.writeText(now)
      else if (typeof ClipboardItem !== 'undefined' && navigator.clipboard.write) {
        const blob = loadFull().then((t) => new Blob([t], { type: 'text/plain' }))
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
      } else await navigator.clipboard.writeText(await loadFull())
      setCopy('copied')
    } catch {
      setCopy('failed')
    }
  }
  if (p.phase === 'binary') return fallback
  return (
    <figure className="m-0 overflow-hidden rounded-card border border-line" data-testid="text-card">
      <figcaption className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 py-1 pl-3 pr-1 font-mono text-xs text-text-2">
        <span className="min-w-0 truncate">{att.name}</span>
        <div className="flex shrink-0 items-center">
          <span role="status" className="px-1">
            {copy === 'copied' ? TEXT.copied : copy === 'failed' ? TEXT.copyFailed : ''}
          </span>
          <button
            type="button"
            aria-label={TEXT.copyLabel(att.name)}
            onClick={copyAll}
            disabled={!ready}
            className={BUTTON}
          >
            <IconCopy width={16} height={16} />
            <span className="hidden sm:inline">{TEXT.copy}</span>
          </button>
          {state === 'ready' && (
            <a
              href={mediaHref(mediaUrl(att.media_id))}
              download={safeFileName(att.name, att.mime)}
              aria-label={TEXT.downloadLabel(att.name)}
              className={BUTTON}
            >
              <IconArrowDown width={16} height={16} />
              <span className="hidden sm:inline">{TEXT.download}</span>
            </a>
          )}
          <button
            ref={expandRef}
            type="button"
            aria-label={TEXT.expand(att.name)}
            onClick={() => setOpen(true)}
            disabled={!ready}
            className={BUTTON}
          >
            <IconExpand width={16} height={16} />
            <span>{TEXT.expandLabel}</span>
          </button>
        </div>
      </figcaption>
      {p.phase === 'large' ? (
        <p className="m-0 grid h-40 place-items-center bg-surface p-4 text-sm text-text-2">{TEXT.large}</p>
      ) : ready && cut ? (
        <>
          {csv ? (
            <CsvTable rows={csv} />
          ) : (
            <section
              // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box the keyboard can reach and scroll
              tabIndex={0}
              aria-label={TEXT.region(att.name)}
              className={`${BOX} max-h-80`}
            >
              <pre data-testid="text-preview" className={PRE}>
                {cut.text}
              </pre>
            </section>
          )}
          {cut.cut && (
            <p className="m-0 border-t border-line px-3 py-1 text-xs text-text-2">
              {cut.cut === 'lines' ? TEXT.cutLines(cut.lines) : TEXT.cutBytes}
            </p>
          )}
        </>
      ) : (
        <div className="grid h-40 place-items-center bg-surface p-4 text-sm text-text-2">
          {state === 'failed' || state === 'fetching' || state === 'gone' || state === 'removed' ? (
            <MediaStatus
              removedDays={removedAfterDays(att.media_id)}
              state={state}
              what={att.name}
              onRetry={retry}
              onLoad={load}
            />
          ) : p.phase === 'failed' ? (
            <span role="alert" className="flex flex-wrap items-center gap-x-3">
              <span>{TEXT.failed(att.name)}</span>
              <button type="button" onClick={retryDoc} className="min-h-11 text-accent-text underline">
                {TEXT.retry}
              </button>
            </span>
          ) : (
            <span role="status">{TEXT.loading(att.name)}</span>
          )}
        </div>
      )}
      {open && ready && <TextFullscreen att={att} load={loadFull} onClose={close} />}
    </figure>
  )
}
