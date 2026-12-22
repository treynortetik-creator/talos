// The page card in the chat: drawn under the agent's message when publish_page put a page in the thread (`Message.page`,
// docs/ORG-PAGES-SPEC.md phase 1). Display only, no approval.
//
// The message is not trusted for anything but which page to ask about: a thread session can mint `page`, so it could name
// another thread's page under a made-up title. The card therefore shows nothing until GET /api/pages/:id answers, and only
// when that page belongs to this message's thread; everything it shows (the title, which version, who can open it) is the
// relay's, never the message's. A page the relay no longer has says so (without the message's title). A version that is no
// longer the current one says this message is about an older one; the card still shows the current page, inline and full screen, in the
// sandboxed frame the relay serves at /p/<id>/frame (an opaque origin, no network), with Open in new tab (/p/<id>, the relay's
// wrapper) and Download (/p/<id>/download, only where the relay has that route). The drawing is HtmlFrameCard, the same card a reply's .html file gets. Share stays
// off until coworker sign-in exists (phase 3).
import type { PageInfoT, PageRefT } from '@talos-app/protocol'
import { useCallback, useEffect, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { Button } from '../../ui/index.ts'
import { HtmlFrameCard } from './HtmlFrameCard.tsx'
import {
  fetchPage,
  fetchPageDownloadable,
  PAGES_TEXT,
  pageDownloadUrl,
  pageFrameUrl,
  pagePageUrl,
  pageShareLabel,
} from './pagesData.ts'

export const PAGE_CARD_TEXT = {
  kicker: 'Page',
  // The relay keeps only the newest ten versions and has no running count, so the card never states a version number: it says
  // whether the page shows its newest version, and how many versions are kept.
  version: (kept: number, newest: boolean) =>
    `${newest ? 'Newest version' : 'Earlier version restored'} \u00b7 ${kept} kept`,
  older: 'This message is about an older version. The card shows the current one.',
  share: 'Share',
  shareLater: 'Coworker sharing comes later.',
  noDownload: 'Downloading this page needs a relay update.',
} as const

/**
 * The relay's answer about page `id`, null until there is one. An ask that failed (the phone woke before its network) is made
 * again when the relay connection is next ready (`readySeq` moves), so at most once per reconnect. An answer is final: a
 * deleted page is not asked about again. `ask` must be stable.
 */
function useAnswer<T>(id: string, ask: (id: string) => Promise<T>): T | null {
  const client = useTalosClient()
  const readySeq = useTalos((s) => s.readySeq ?? 0)
  const [answer, setAnswer] = useState<T | null>(null)
  // `readySeq` when the ask that failed was made: a reconnect while it was still out counts too
  const [failedAt, setFailedAt] = useState<number | null>(null)
  const [attempt, setAttempt] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is the trigger
  useEffect(() => {
    let live = true
    const askedAt = client.store.getState().readySeq ?? 0
    setAnswer(null)
    setFailedAt(null)
    ask(id).then(
      (a) => live && setAnswer(() => a),
      () => live && setFailedAt(askedAt),
    )
    return () => {
      live = false
    }
  }, [client, id, ask, attempt])
  useEffect(() => {
    if (failedAt !== null && failedAt !== readySeq) setAttempt((n) => n + 1)
  }, [failedAt, readySeq])
  return answer
}

function usePageInfo(id: string): PageInfoT | 'missing' | null {
  const client = useTalosClient()
  return useAnswer(
    id,
    useCallback((x: string) => fetchPage(client, x), [client]),
  )
}

/** null until the relay has answered (or when it could not): no Download, and nothing said about it. */
const useDownloadable = (id: string): boolean | null => useAnswer(id, fetchPageDownloadable)

export function PageCard({
  pageRef,
  threadId,
  nowMs = Date.now(),
  className,
}: {
  pageRef: PageRefT
  /** The thread of the message that carries the card: a page from any other thread draws no card. */
  threadId: string
  nowMs?: number
  className?: string | undefined
}) {
  const info = usePageInfo(pageRef.page_id)
  if (info === 'missing')
    return (
      <p data-testid="page-missing" className={cn('m-0 text-sm text-text-2', className)}>
        {PAGES_TEXT.missing}
      </p>
    )
  // not yet known, not reachable, or not this thread's: the message's own text is all there is
  if (!info || info.thread_id !== threadId) return null
  return <Card page={info} version={pageRef.version} nowMs={nowMs} className={className} />
}

function Card({
  page,
  version,
  nowMs,
  className,
}: {
  page: PageInfoT
  version: string
  nowMs: number
  className?: string | undefined
}) {
  const downloadable = useDownloadable(page.id)
  const older = version !== page.current
  const shareId = `share-later-${page.id}`
  return (
    <article
      aria-label={`${PAGE_CARD_TEXT.kicker}: ${page.title}`}
      data-testid="page-card"
      className={cn('flex flex-col gap-3 rounded-card border border-line bg-surface p-4', className)}
    >
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="text-xs font-semibold tracking-wide text-text-2 uppercase">{PAGE_CARD_TEXT.kicker}</span>
          <h3 className="m-0 truncate text-base font-semibold">{page.title}</h3>
          <span className="text-xs text-text-2">
            {PAGE_CARD_TEXT.version(page.versions.length, page.versions[0]?.hash === page.current)}
          </span>
        </div>
        <span data-chip="share" className="shrink-0 rounded-pill border border-line px-2 py-0.5 text-xs text-text-2">
          {pageShareLabel(page.share, nowMs)}
        </span>
      </div>
      <HtmlFrameCard
        name={page.title}
        published
        pin={{ id: page.id, kind: 'page', title: page.title }}
        frameSrc={pageFrameUrl(page.id)}
        newTabHref={pagePageUrl(page.id)}
        downloadHref={downloadable ? pageDownloadUrl(page.id) : undefined}
      />
      {downloadable === false && (
        <p data-testid="page-no-download" className="m-0 text-xs text-text-2">
          {PAGE_CARD_TEXT.noDownload}
        </p>
      )}
      {older && (
        <p data-testid="page-older" className="m-0 text-xs text-text-2">
          {PAGE_CARD_TEXT.older}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" disabled aria-describedby={shareId}>
          {PAGE_CARD_TEXT.share}
        </Button>
        <span id={shareId} className="text-xs text-text-2">
          {PAGE_CARD_TEXT.shareLater}
        </span>
      </div>
    </article>
  )
}
