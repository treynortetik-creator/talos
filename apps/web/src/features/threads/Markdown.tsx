import { type KeyboardEvent, type MouseEvent, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { announceCopy } from '../../lib/announceCopy.ts'
import { getMathVersion, type MdImages, renderMarkdown, subscribeMath } from '../../lib/markdown.ts'
import { openPath } from '../../lib/openPath.ts'
import { getPlatform } from '../../lib/platform.ts'
import { lazyPanel } from '../../ui/lazyPanel.tsx'
import { codeLang, codeStrip } from './codeStrip.ts'
import { markdownPieces, renderPieces } from './markdownPieces.ts'
import { type RunContext, useRunSlots } from './RunButton.tsx'
import { useReadMark } from './readMark.ts'
import { remeasure, useScrollFade } from './scrollFade.ts'
import { TableCopyButtons } from './TableCopy.tsx'

// The code block remains visible until the diagram is ready, and when it cannot be loaded.
const MermaidBlocks = lazyPanel(
  async () => (await import('./MermaidBlocks.tsx')).MermaidBlocks,
  ({ retry }) =>
    retry ? null : (
      <span className="sr-only" role="status">
        Loading…
      </span>
    ),
)

/** Agent and owner markdown. Links leave the app only through `platform.openExternal`; a link to a Talos page opens it here. */
export function Markdown({
  text,
  run,
  images,
  onOpenFile,
  diagrams,
  appLinks = false,
  readId,
}: {
  text: string
  run?: RunContext
  images?: MdImages
  /** A reply's relative file link ("src/a.ts:12") opens here, with the cited line. Without it such a link is plain text. */
  onOpenFile?: (path: string, line?: number) => void
  /** An agent reply draws its Mermaid fences as diagrams; the code stays one tap away. */
  diagrams?: boolean
  /** An agent's answer: a link to one of Talos's own pages opens it here. Without it such a link is plain text. */
  appLinks?: boolean
  /** The message this is, when it can be read aloud: the paragraph being read is marked. */
  readId?: string | undefined
}) {
  // Temml loads the first time a formula appears; the version bump draws the formulas once it is there.
  const math = useSyncExternalStore(subscribeMath, getMathVersion)
  // A long text is drawn in pieces (markdownPieces.ts); a short one is one piece, drawn whole as it always was.
  const pieces = useMemo(() => markdownPieces(text), [text])
  // What each piece drew, by the piece's exact text. It is dropped when the images or the formula engine change what a piece draws.
  const cache = useRef<{ images: MdImages | undefined; math: number; drawn: Map<string, string> } | null>(null)
  const drawn = useMemo(() => {
    const opts = { ...(images ? { images } : {}), appLinks }
    if (!pieces) return { whole: renderMarkdown(text, opts), parts: null }
    let own = cache.current
    if (!own || own.images !== images || own.math !== math) {
      own = { images, math, drawn: new Map<string, string>() }
      cache.current = own
    }
    return { whole: null, parts: renderPieces(pieces, (t) => renderMarkdown(t, opts), own.drawn) }
  }, [pieces, text, images, math, appLinks])
  const html = drawn.whole ?? (drawn.parts as string[]).join('')
  const box = useRef<HTMLDivElement>(null)
  // Every code block gets a Copy button (added after render: the HTML comes from the sanitizer, which keeps no buttons).
  // biome-ignore lint/correctness/useExhaustiveDependencies: html is the trigger
  useEffect(() => {
    for (const pre of Array.from(box.current?.querySelectorAll('pre') ?? [])) {
      if (pre.querySelector('[data-code-strip]')) continue
      const lang = codeLang(pre)
      // the diagram's own header above this block already says mermaid
      pre.append(codeStrip(diagrams && lang === 'mermaid' ? '' : lang, pre.hasAttribute('data-wrap')))
    }
    // A wide table scrolls sideways inside itself (app.css); it takes focus so the arrow keys can scroll it too.
    for (const table of Array.from(box.current?.querySelectorAll('table') ?? [])) table.tabIndex = 0
  }, [html])
  // Shell blocks get a Run button when the caller says where the message sits (a thread message, never a note or a caption).
  // After the strips: the button goes into the block's strip.
  const runSlots = useRunSlots(box, html, text, run)
  useScrollFade(box, html)
  useReadMark(box, html, text, readId)
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const wrap = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-wrap-code]')
    if (wrap) {
      const pre = wrap.closest('pre')
      const on = pre?.toggleAttribute('data-wrap')
      wrap.setAttribute('aria-pressed', String(!!on))
      remeasure(pre)
      return
    }
    const copy = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-copy-code]')
    if (copy) {
      const pre = copy.closest('pre')?.cloneNode(true) as HTMLElement | undefined
      for (const x of Array.from(pre?.querySelectorAll('[data-code-strip]') ?? [])) x.remove()
      const text = pre?.textContent ?? ''
      const done = (ok: boolean) => {
        announceCopy(ok)
        copy.textContent = ok ? 'Copied' : "Couldn't copy"
        setTimeout(() => {
          copy.textContent = 'Copy'
        }, 1500)
      }
      navigator.clipboard.writeText(text).then(
        () => done(true),
        () => done(false),
      )
      return
    }
    const a = (e.target as HTMLElement).closest('a')
    if (!a) return
    e.preventDefault()
    const file = a.getAttribute('data-md-file')
    if (file) {
      const line = Number(a.getAttribute('data-md-line'))
      onOpenFile?.(file, line > 0 ? line : undefined)
      return
    }
    const page = a.getAttribute('data-md-page')
    if (page) {
      openPath(page)
      return
    }
    const href = a.getAttribute('href')
    if (href) getPlatform().openExternal(href)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest('a[data-md-file],a[data-md-page]')
    if (a && e.key === 'Enter') (a as HTMLElement).click()
  }
  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: delegated handler; the links inside stay focusable and activatable */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: keyboard activation of a link fires click, which this intercepts */}
      <div
        ref={box}
        className="prose-talos"
        onClick={onClick}
        onKeyDown={onKeyDown}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized by DOMPurify in renderMarkdown
        // biome-ignore lint/security/noDangerouslySetInnerHtmlWithChildren: the HTML is only set when there are no pieces (no children)
        dangerouslySetInnerHTML={pieces ? undefined : { __html: html }}
      >
        {pieces?.map((piece, i) =>
          piece.source ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: a piece keeps its place as the text grows, so its markup is reused
            <div key={i} data-md-chunk="" style={{ display: 'contents' }}>
              <pre className="m-0 whitespace-pre-wrap font-mono text-sm">{piece.text}</pre>
            </div>
          ) : (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: a piece keeps its place as the text grows, so its markup is reused
              key={i}
              data-md-chunk=""
              style={{ display: 'contents' }}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized by DOMPurify in renderMarkdown
              dangerouslySetInnerHTML={{ __html: (drawn.parts as string[])[i] as string }}
            />
          ),
        )}
      </div>
      {diagrams && html.includes('language-mermaid') && <MermaidBlocks box={box} html={html} />}
      {html.includes('<table') && <TableCopyButtons box={box} html={html} />}
      {runSlots}
    </>
  )
}
