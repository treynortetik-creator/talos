// The one card for agent HTML in the chat: a caption bar (the name, Open in new tab, Download, Expand) over the page in its
// sandboxed frame. A reply's .html file (Attachments.tsx HtmlPageCard) and an org page (PageCard.tsx) both draw it; they
// differ only in the three addresses and in what shows before the page can load.
import { useCallback, useRef, useState } from 'react'
import { onOwnServer } from '../../lib/ownServer.ts'
import { cn } from '../../ui/cn.ts'
import { IconArrowDown, IconExpand, IconLink } from '../../ui/icons.tsx'
import { FrameOverlay, SandboxedFrame } from '../../ui/SandboxedFrame.tsx'
import { PinButton, type PinTarget } from '../files/pins.tsx'

export const HTML_FRAME_TEXT = {
  newTab: 'Open in new tab',
  download: 'Download',
  expand: 'Expand',
  newTabLabel: (name: string) => `Open ${name} in a new tab`,
  downloadLabel: (name: string) => `Download ${name}`,
  expandLabel: (name: string) => `Expand ${name} to full screen`,
} as const

/** The saved file's name: the page's name with `.html` once. */
export const htmlDownloadName = (name: string) => (/\.html?$/i.test(name) ? name : `${name}.html`)

const BUTTON =
  'flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-pill px-2 text-text-2 hover:text-text'

export function HtmlFrameCard({
  action,
  drag,
  name,
  frameSrc,
  newTabHref,
  downloadHref,
  published = false,
  ready = true,
  placeholder,
  pin,
  className,
}: {
  action?: React.ReactNode
  drag?: React.HTMLAttributes<HTMLSpanElement> | undefined
  name: string
  /** The sandboxed page the preview and the full-screen overlay load. */
  frameSrc: string
  /** A tab of its own (top level, safe: the relay serves the page sandboxed or inside its own wrapper). */
  newTabHref: string
  /** Left out when there is nothing to download from: no Download link. */
  downloadHref?: string | undefined
  /** False while the page cannot load yet: no links, no Expand, and `placeholder` where the page goes. */
  published?: boolean
  ready?: boolean
  placeholder?: React.ReactNode
  /** What Pin in Library pins; left out, the card has no pin button. */
  pin?: PinTarget | undefined
  className?: string
}) {
  const [open, setOpen] = useState(false)
  // The page runs at once on every engine (owner, 2026-11-18): the sandbox is the boundary, and on Chromium, where a page
  // can pull keyboard focus without a tap, SandboxedFrame's focus guard hands it back and hides a page that keeps at it.
  const expandRef = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => {
    setOpen(false)
    // Focus goes back to the button that opened the overlay.
    requestAnimationFrame(() => expandRef.current?.focus())
  }, [])
  return (
    <figure className={cn('m-0 overflow-hidden rounded-card border border-line', className)}>
      <figcaption className="flex items-center justify-between gap-2 border-b border-line bg-surface-2 py-1 pl-3 pr-1 font-mono text-xs text-text-2">
        <span className="min-w-0 truncate" {...(ready && drag)}>
          {name}
        </span>
        <div className="flex shrink-0 flex-wrap items-center justify-end">
          {ready && (
            <>
              {!onOwnServer() && ( // the browser is not signed in there and doesn't trust it
                <a
                  href={newTabHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={HTML_FRAME_TEXT.newTabLabel(name)}
                  className={BUTTON}
                >
                  <IconLink width={16} height={16} />
                  <span className="hidden sm:inline">{HTML_FRAME_TEXT.newTab}</span>
                </a>
              )}
              {downloadHref && (
                <a
                  href={downloadHref}
                  download={htmlDownloadName(name)}
                  aria-label={HTML_FRAME_TEXT.downloadLabel(name)}
                  className={BUTTON}
                >
                  <IconArrowDown width={16} height={16} />
                  <span className="hidden sm:inline">{HTML_FRAME_TEXT.download}</span>
                </a>
              )}
            </>
          )}
          {pin && <PinButton target={pin} />}
          <button
            ref={expandRef}
            type="button"
            aria-label={HTML_FRAME_TEXT.expandLabel(name)}
            onClick={() => setOpen(true)}
            disabled={!ready}
            className={`${BUTTON} disabled:opacity-50`}
          >
            <IconExpand width={16} height={16} />
            <span>{HTML_FRAME_TEXT.expand}</span>
          </button>
        </div>
      </figcaption>
      {/* Opaque origin: no cookies, no same-origin access (5.4). The attributes are fixed in SandboxedFrame. */}
      {ready ? (
        <div className="h-80">
          <FrameOverlay
            active={open}
            action={action}
            title={name}
            onClose={close}
            link={newTabHref}
            includePage={published}
          >
            <SandboxedFrame
              title={open ? `${name} (full screen)` : name}
              src={frameSrc}
              loading="lazy"
              tabIndex={open && published ? 0 : undefined}
              openLinks
              className={cn('block w-full bg-surface', open ? 'min-h-0 flex-1' : 'h-80')}
            />
          </FrameOverlay>
        </div>
      ) : (
        placeholder
      )}
    </figure>
  )
}
