// A Markdown attachment (.md) opens in the app the way an HTML page does: a card in the timeline (`MarkdownFileCard`) with an Expand
// that takes the whole viewport. The text is rendered by the one markdown renderer (lib/markdown.ts via ./Markdown.tsx): no raw HTML,
// links leave through `platform.openExternal`, and a relative image shows only if it names an image attachment of the same message.
// Files over LARGE_BYTES are cut into chunks (markdownDoc.ts) and drawn one chunk at a time as the reader scrolls.

import type { AttachmentRefT } from '@talos-app/protocol'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { type MdImages, parseMarkdown } from '../../lib/markdown.ts'
import { markdownDefinitions, withMarkdownDefinitions } from '../../lib/markdownChunks.ts'
import { cn } from '../../ui/cn.ts'
import { IconClose, IconExpand } from '../../ui/icons.tsx'
import { PopoverBox } from '../../ui/popover.tsx'
import { OVERLAY_BOX_CLASS, useFrameOverlay } from '../../ui/SandboxedFrame.tsx'
import { fileTarget, PinButton } from '../files/pins.tsx'
import { CopyFile, fileDrag } from './CopyFile.tsx'
import { Markdown } from './Markdown.tsx'
import { MediaStatus } from './MediaStatus.tsx'
import { type Chunk, type Heading, isOutlineHeading, LARGE_BYTES, siblingImages, splitDoc } from './markdownDoc.ts'
import { MD_TEXT } from './markdownViewerText.ts'
import { mediaUrl, removedAfterDays, useMediaGate } from './media.ts'

const FIND_MAX = 10_000

type Mode = 'rendered' | 'source'

/** The file's text, once the media gate says the bytes are there. */
export function useDocText(url: string, enabled: boolean) {
  const [text, setText] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-runs the read
  useEffect(() => {
    if (!enabled) return
    const ac = new AbortController()
    setFailed(false)
    void fetch(url, { credentials: 'same-origin', signal: ac.signal })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then(setText)
      .catch(() => {
        if (!ac.signal.aborted) setFailed(true)
      })
    return () => ac.abort()
  }, [url, enabled, attempt])
  return { text, failed, retry: () => setAttempt((a) => a + 1) }
}

/** Gives the headings of a drawn chunk the ids the outline jumps to (kept if the markup is redrawn, e.g. when maths loads). */
function useHeadingIds(
  box: React.RefObject<HTMLElement | null>,
  prefix: string,
  entries: Heading[],
  on: boolean,
  source: string,
) {
  useEffect(() => {
    const el = box.current
    if (!el || !on) return
    let parsed: ReturnType<typeof parseMarkdown> | undefined
    const assign = () => {
      let dom = Array.from(el.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'))
      // A heading inside a quote or a list item may or may not be an outline entry (`> ## x` is not, an indented `## x` in an item
      // is). Only then is the source read again, by the same parser that drew it, to leave out the ones Contents does not list.
      if (dom.some((h) => h.closest('blockquote,li'))) {
        parsed ??= parseMarkdown(source).filter((t) => t.type === 'heading_open')
        if (parsed.length === dom.length) {
          const lines = source.split('\n')
          dom = dom.filter((_, i) => isOutlineHeading(lines, (parsed?.[i]?.map as [number, number] | null) ?? null))
        }
      }
      let at = 0
      for (const h of entries) {
        while (at < dom.length && dom[at]?.tagName !== `H${h.level}`) at++
        const node = dom[at++]
        if (!node) return
        node.id = `${prefix}-${h.index}`
        node.tabIndex = -1
      }
    }
    assign()
    const mo = new MutationObserver(assign)
    mo.observe(el, { childList: true, subtree: true })
    return () => mo.disconnect()
  }, [box, prefix, entries, on, source])
}

function ChunkView({
  chunk,
  n,
  mode,
  images,
  prefix,
  entries,
  definitions,
}: {
  chunk: Chunk
  n: number
  mode: Mode
  images: MdImages
  prefix: string
  entries: Heading[]
  /** The link definitions of the whole file, added to what is drawn (never to the Source view). */
  definitions: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const drawn = useMemo(() => withMarkdownDefinitions(chunk.text, definitions, n), [chunk.text, definitions, n])
  useHeadingIds(box, prefix, entries, mode === 'rendered', drawn)
  return (
    <div ref={box} data-chunk={n}>
      {mode === 'source' ? (
        <pre className="m-0 whitespace-pre-wrap break-words font-mono text-sm" data-testid="md-source">
          {chunk.text}
        </pre>
      ) : (
        <Markdown text={drawn} images={images} />
      )}
    </div>
  )
}

export const seg =
  'min-h-11 px-3 text-sm text-text-2 hover:text-text focus-visible:outline-2 focus-visible:outline-focus aria-pressed:bg-surface-2 aria-pressed:font-semibold aria-pressed:text-text'

/** The document: toolbar (Rendered / Source, Contents), the outline, and the text. `tall` fills its parent; otherwise it is a short scroll box. */
export function MarkdownDoc({
  att,
  text,
  images,
  tall,
}: {
  att: Pick<AttachmentRefT, 'name'>
  text: string
  images: MdImages
  tall?: boolean
}) {
  const { chunks, headings } = useMemo(() => splitDoc(text), [text])
  // A chunk is drawn alone, so the file's link definitions (one pass over the text, kept until the text changes) go with each.
  const definitions = useMemo(() => (chunks.length > 1 ? markdownDefinitions(text) : ''), [chunks.length, text])
  const prefix = useId().replace(/:/g, '')
  const [mode, setMode] = useState<Mode>('rendered')
  const [shown, setShown] = useState(1)
  const [toc, setToc] = useState(false)
  const [pending, setPending] = useState<number | null>(null)
  const region = useRef<HTMLDivElement>(null)
  const sentinel = useRef<HTMLDivElement>(null)
  const large = text.length > LARGE_BYTES
  const more = shown < chunks.length
  const [finding, setFinding] = useState(false)
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const [pendingFind, setPendingFind] = useState<{ chunk: number; k: number } | null>(null)
  const findBtn = useRef<HTMLButtonElement>(null)
  const findInput = useRef<HTMLInputElement>(null)
  // Every match in every part (the whole text is in memory, drawn or not), as { part, nth-in-part }.
  const matches = useMemo(() => {
    const out: { chunk: number; k: number }[] = []
    const q = query.toLowerCase()
    if (!finding || !q) return out
    for (let c = 0; c < chunks.length && out.length < FIND_MAX; c++) {
      const t = (chunks[c]?.text ?? '').toLowerCase()
      let k = 0
      for (let i = t.indexOf(q); i >= 0 && out.length < FIND_MAX; i = t.indexOf(q, i + q.length))
        out.push({ chunk: c, k: k++ })
    }
    return out
  }, [finding, query, chunks])
  const stepTo = useCallback(
    (i: number) => {
      const m = matches[i]
      if (!m) return
      setAt(i)
      setMode('rendered')
      setShown((n) => Math.max(n, m.chunk + 1))
      setPendingFind(m)
    },
    [matches],
  )
  // A new query lands on its first match.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a changed query re-aims at the first match
  useEffect(() => {
    if (query && matches.length) stepTo(0)
  }, [query])
  const step = (d: number) => {
    if (matches.length) stepTo((at + d + matches.length) % matches.length)
  }
  const closeFind = () => {
    setFinding(false)
    setQuery('')
    setPendingFind(null)
    requestAnimationFrame(() => findBtn.current?.focus())
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once the part holding the match is drawn
  useEffect(() => {
    if (!pendingFind) return
    const box = region.current?.querySelector<HTMLElement>(`[data-chunk="${pendingFind.chunk}"]`)
    if (!box) return
    const q = query.toLowerCase()
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
    let seen = 0
    let hit: Range | null = null
    for (let n = walker.nextNode(); n && !hit; n = walker.nextNode()) {
      const t = (n.nodeValue ?? '').toLowerCase()
      for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) {
        if (seen++ === pendingFind.k) {
          hit = document.createRange()
          hit.setStart(n, i)
          hit.setEnd(n, i + q.length)
          break
        }
      }
    }
    const target = hit?.startContainer.parentElement ?? box
    target.scrollIntoView({ block: 'center' })
    if (hit) {
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(hit)
    }
    setPendingFind(null)
  }, [pendingFind, shown, mode])

  const byChunk = useMemo(() => chunks.map((_, i) => headings.filter((h) => h.chunk === i)), [chunks, headings])

  // The next part is drawn when the end of the drawn text comes into view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `shown` re-observes, so a sentinel still in view draws the next part
  useEffect(() => {
    const s = sentinel.current
    if (!more || !s || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (e) => {
        if (e.some((x) => x.isIntersecting)) setShown((n) => Math.min(n + 1, chunks.length))
      },
      { root: region.current, rootMargin: '600px 0px' },
    )
    io.observe(s)
    return () => io.disconnect()
  }, [more, shown, chunks.length])

  const goto = useCallback((h: Heading) => {
    setMode('rendered')
    setShown((n) => Math.max(n, h.chunk + 1))
    setPending(h.index)
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once the chunk holding the heading is drawn
  useEffect(() => {
    if (pending === null) return
    const el = region.current
    const target =
      el?.querySelector<HTMLElement>(`#${prefix}-${pending}`) ??
      el?.querySelector<HTMLElement>(`[data-chunk="${headings[pending]?.chunk}"]`)
    if (!target) return
    target.scrollIntoView({ block: 'start' })
    target.focus({ preventScroll: true })
    setPending(null)
  }, [pending, shown, mode, prefix, headings])

  return (
    <div className={cn('flex min-h-0 flex-col', tall && 'flex-1')}>
      <div className="flex flex-wrap items-center gap-x-2 border-b border-line bg-surface-2 px-2">
        <fieldset aria-label={MD_TEXT.viewAria} className="m-0 flex min-w-0 border-0 p-0">
          <button type="button" aria-pressed={mode === 'rendered'} onClick={() => setMode('rendered')} className={seg}>
            {MD_TEXT.rendered}
          </button>
          <button type="button" aria-pressed={mode === 'source'} onClick={() => setMode('source')} className={seg}>
            {MD_TEXT.source}
          </button>
        </fieldset>
        <button
          ref={findBtn}
          type="button"
          aria-expanded={finding}
          onClick={() => {
            setFinding(true)
            requestAnimationFrame(() => findInput.current?.focus())
          }}
          className={cn(seg, 'ml-auto')}
        >
          {MD_TEXT.find}
        </button>
        {headings.length >= 3 && (
          <button
            type="button"
            aria-expanded={toc}
            aria-controls={`${prefix}-toc`}
            onClick={() => setToc((v) => !v)}
            className={seg}
          >
            {MD_TEXT.contents}
          </button>
        )}
      </div>
      {finding && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-surface px-2">
          <input
            ref={findInput}
            type="search"
            value={query}
            aria-label={MD_TEXT.findAria(att.name)}
            onChange={(e) => {
              setQuery(e.target.value)
              setAt(0)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                step(e.shiftKey ? -1 : 1)
              } else if (e.key === 'Escape') {
                e.stopPropagation()
                closeFind()
              }
            }}
            className="min-h-11 min-w-0 flex-1 rounded border border-line bg-surface px-2 text-sm text-text focus-visible:outline-2 focus-visible:outline-focus"
          />
          <span aria-live="polite" data-testid="md-find-count" className="text-xs text-text-2">
            {!query ? '' : matches.length ? MD_TEXT.findCount(at + 1, matches.length) : MD_TEXT.findNone}
          </span>
          {matches.length >= FIND_MAX && <span className="text-xs text-text-2">{MD_TEXT.findCapped(FIND_MAX)}</span>}
          <button type="button" onClick={() => step(-1)} disabled={!matches.length} className={seg}>
            {MD_TEXT.findPrev}
          </button>
          <button type="button" onClick={() => step(1)} disabled={!matches.length} className={seg}>
            {MD_TEXT.findNext}
          </button>
          <button type="button" onClick={closeFind} className={seg}>
            {MD_TEXT.findClose}
          </button>
        </div>
      )}
      {toc && (
        <nav
          id={`${prefix}-toc`}
          aria-label={MD_TEXT.contentsAria(att.name)}
          className="max-h-48 overflow-auto border-b border-line bg-surface px-2 py-1"
        >
          <ul className="m-0 list-none p-0">
            {headings.map((h) => (
              <li key={h.index} style={{ paddingLeft: `${(h.level - 1) * 12}px` }}>
                <button
                  type="button"
                  onClick={() => goto(h)}
                  className="min-h-11 w-full truncate text-left text-sm text-accent-text hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                >
                  {h.text || '—'}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}
      {large && (
        <p className="m-0 border-b border-line px-3 py-1 text-xs text-text-2" data-testid="md-large-note">
          {MD_TEXT.largeNote(chunks.length)}
        </p>
      )}
      <section
        ref={region}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box the keyboard can reach and scroll
        tabIndex={0}
        aria-label={mode === 'source' ? MD_TEXT.sourceRegion(att.name) : MD_TEXT.region(att.name)}
        data-testid="md-region"
        data-ask-document={att.name}
        data-ask-format={mode}
        className={cn('min-h-0 overflow-auto bg-surface p-3 text-text', tall ? 'flex-1' : 'max-h-80')}
      >
        {chunks.slice(0, shown).map((c, i) => (
          <ChunkView
            // biome-ignore lint/suspicious/noArrayIndexKey: chunks are positional and never reordered
            key={i}
            chunk={c}
            n={i}
            mode={mode}
            images={images}
            prefix={prefix}
            entries={byChunk[i] ?? []}
            definitions={definitions}
          />
        ))}
        {more && (
          <div ref={sentinel} className="flex flex-wrap items-center gap-2 py-2" data-testid="md-more">
            <button
              type="button"
              onClick={() => setShown((n) => n + 1)}
              className="min-h-11 rounded-pill border border-line px-3 text-sm text-text-2 hover:text-text"
            >
              {MD_TEXT.loadMore(shown, chunks.length)}
            </button>
            <button
              type="button"
              onClick={() => setShown(chunks.length)}
              className="min-h-11 rounded-pill px-3 text-sm text-text-2 underline hover:text-text"
            >
              {MD_TEXT.showAll}
            </button>
          </div>
        )}
      </section>
    </div>
  )
}

function MarkdownFullscreen({
  att,
  text,
  images,
  onClose,
}: {
  att: AttachmentRefT
  text: string
  images: MdImages
  onClose: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  // The same box as state: a menu in the document (a table's Copy) opens inside it.
  const [menuBox, setMenuBox] = useState<HTMLDivElement | null>(null)
  useEffect(() => setMenuBox(box.current), [])
  const closeBtn = useRef<HTMLButtonElement>(null)
  // The whole dialog is the Tab ring (not just the bar): the document has controls of its own.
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
        <span className="min-w-0 flex-1 truncate" {...fileDrag(att)}>
          {att.name}
        </span>
        <CopyFile att={att} />
        <button
          ref={closeBtn}
          data-document-close=""
          type="button"
          aria-label={MD_TEXT.closeLabel}
          title={MD_TEXT.close}
          onClick={onClose}
          className="grid size-11 shrink-0 place-items-center rounded-pill text-text hover:bg-surface"
        >
          <IconClose width={22} height={22} />
        </button>
      </div>
      <PopoverBox.Provider value={menuBox}>
        <MarkdownDoc att={att} text={text} images={images} tall />
      </PopoverBox.Provider>
    </div>
  )
}

export function MarkdownFileCard({
  att,
  siblings = [],
}: {
  att: AttachmentRefT
  siblings?: readonly AttachmentRefT[]
}) {
  const { state, relayFull, retry, load, url } = useMediaGate(att, mediaUrl(att.media_id))
  const doc = useDocText(url, state === 'ready')
  const [open, setOpen] = useState(false)
  const expandRef = useRef<HTMLButtonElement>(null)
  const images = useMemo(() => siblingImages(att, siblings), [att, siblings])
  const close = useCallback(() => {
    setOpen(false)
    requestAnimationFrame(() => expandRef.current?.focus())
  }, [])
  const ready = state === 'ready' && doc.text !== null
  return (
    <figure className="m-0 overflow-hidden rounded-card border border-line" data-testid="md-card">
      <figcaption className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 py-1 pl-3 pr-1 font-mono text-xs text-text-2">
        <span className="min-w-0 truncate" {...(state === 'ready' && fileDrag(att))}>
          {att.name}
        </span>
        <div className="flex shrink-0 flex-wrap items-center justify-end">
          <PinButton target={fileTarget(att)} />
          <button
            ref={expandRef}
            type="button"
            aria-label={MD_TEXT.expand(att.name)}
            onClick={() => setOpen(true)}
            disabled={!ready}
            className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-pill px-2 text-text-2 hover:text-text disabled:opacity-50"
          >
            <IconExpand width={16} height={16} />
            <span>{MD_TEXT.expandLabel}</span>
          </button>
        </div>
      </figcaption>
      {ready ? (
        <MarkdownDoc att={att} text={doc.text as string} images={images} />
      ) : (
        <div className="grid h-40 place-items-center bg-surface p-4 text-sm text-text-2">
          {state !== 'ready' && state !== 'checking' ? (
            <MediaStatus
              relayFull={relayFull}
              removedDays={removedAfterDays(att.media_id)}
              state={state}
              what={att.name}
              onRetry={retry}
              onLoad={load}
            />
          ) : doc.failed ? (
            <span role="alert" className="flex flex-wrap items-center gap-x-3">
              <span>{MD_TEXT.failed(att.name)}</span>
              <button type="button" onClick={doc.retry} className="min-h-11 text-accent-text underline">
                {MD_TEXT.retry}
              </button>
            </span>
          ) : (
            <span role="status">{MD_TEXT.loading(att.name)}</span>
          )}
        </div>
      )}
      {open && ready && <MarkdownFullscreen att={att} text={doc.text as string} images={images} onClose={close} />}
    </figure>
  )
}
