// `/t/:thread?m=<id>`: a read-only view of a past conversation around one message, built from
// `history.request{around_id}` and its Older / Newer pages. It is NEVER merged into the live timeline: it holds its own
// list, renders the same MessageView, and has no composer.

import type { InboxItemT, MessageT } from '@talos-app/protocol'
import { ownValue } from '@talos-app/protocol'
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { SearchFallbackError, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { dayLabel } from '../../lib/format.ts'
import { macWords } from '../../lib/hostWords.ts'
import { replyExcerpt } from '../../lib/replyExcerpt.ts'
import { useShownThread } from '../../lib/threadWindow.ts'
import { cn } from '../../ui/cn.ts'
import { RowErrorBoundary, rowRevision } from '../../ui/ErrorBoundary.tsx'
import { IconBack } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { BugCornerButton } from '../bugreport/BugButton.tsx'
import { useComposerStore } from '../composer/composerStore.ts'
import type { ContextViewProps } from '../contracts.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useAnswererName } from '../thread-sessions/threadAgent.ts'
import { ImageViewer } from '../threads/ImageViewer.tsx'
import { MessageView } from '../threads/MessageView.tsx'
import { picturesIn } from '../threads/pictures.ts'
import { ThreadName } from '../threads/ThreadName.tsx'
import { useImageViewer } from '../threads/useImageViewer.ts'

type Load = 'loading' | 'ready' | 'offline' | 'missing' | 'error'
const CACHE_PAGE_SIZE = 25
type HistoryWindow = {
  messages: MessageT[]
  hasMore: boolean
  hasNewer: boolean
  cache?: { list: MessageT[]; from: number; to: number }
}
const EMPTY_HISTORY: HistoryWindow = { messages: [], hasMore: false, hasNewer: false }

function cachedWindow(list: MessageT[], start: number, end: number): HistoryWindow {
  const from = Math.max(0, start)
  const to = Math.min(list.length, end)
  return { messages: list.slice(from, to), hasMore: from > 0, hasNewer: to < list.length, cache: { list, from, to } }
}

function around(list: MessageT[] | undefined, threadId: string, messageId: string): HistoryWindow {
  const i = list?.findIndex((m) => m.id === messageId && m.thread_id === threadId) ?? -1
  return list && i >= 0 ? cachedWindow(list, i - CACHE_PAGE_SIZE, i + 1 + CACHE_PAGE_SIZE) : EMPTY_HISTORY
}

const NONE: InboxItemT[] = []
const cachedHistoryNote = {
  get mac_offline() {
    return macWords('Your Mac is offline. Showing messages from this device.')
  },
  socket_offline: "You're offline. Showing messages from this device.",
  timeout: "Your Mac didn't answer in time. Showing messages from this device.",
}
const pageFallbackNote = {
  get mac_offline() {
    return macWords('Your Mac is offline. Try again when it is back.')
  },
  socket_offline: "You're offline. Try again when you're back online.",
  timeout: "Your Mac didn't answer in time. Try again.",
}

export function ContextView({ threadId, messageId }: ContextViewProps) {
  const client = useTalosClient()
  const nav = useNavigate()
  const location = useLocation()
  const phone = useMediaQuery(PHONE_QUERY)
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  const answerer = useAnswererName(threadId)
  const cards = useTalos((s) => s.cards)
  useShownThread(threadId)
  const cachedList = useTalos((s) => ownValue(s.messages, threadId))
  const [{ messages: msgs, hasMore, hasNewer, cache }, setHistory] = useState(() =>
    around(cachedList, threadId, messageId),
  )
  const [load, setLoad] = useState<Load>('loading')
  const [fallbackReason, setFallbackReason] = useState<keyof typeof cachedHistoryNote>('mac_offline')
  const [attempt, setAttempt] = useState(0)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const [busy, setBusy] = useState<'older' | 'newer' | null>(null)
  const [pageNote, setPageNote] = useState<{ dir: 'older' | 'newer'; text: string } | null>(null)
  // The Mac's reason when an Older / Newer page fails (clock off, update the app, no answer); cleared on the next try.
  const [pageError, setPageError] = useState<string | null>(null)
  const { viewer, openViewer, closeViewer } = useImageViewer()
  const anchorRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const scrollAnchor = useRef<{ row: Element; top: number } | null>(null)
  const latest = () => nav(`/t/${threadId}`)
  // Back to whatever listed this message. A link opened with nothing behind it goes to the threads, as a thread does. The
  // router numbers its entries from 0; the key alone misses a first entry that was replaced (the sign-in page, for one).
  const back = () => {
    const first = location.key === 'default' || window.history.state?.idx === 0
    if (first) nav('/threads', { replace: true })
    else nav(-1)
  }

  const pending = useConnectionMeta((s) => s.queuedIds.includes(messageId) || Boolean(ownValue(s.failed, messageId)))
  const anchor = msgs.find((m) => m.id === messageId && m.thread_id === threadId)
  const hasAnchor = Boolean(anchor)

  // biome-ignore lint/correctness/useExhaustiveDependencies: use the cache snapshot from the start of each request
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        if (!client.search) throw new TalosClientError('search_unavailable', 'unavailable')
        const r = await client.search.context(threadId, { aroundId: messageId })
        if (!live) return
        if (!r.messages.some((m) => m.id === messageId && m.thread_id === threadId)) {
          setHistory(EMPTY_HISTORY)
          return setLoad('missing')
        }
        rememberRow(anchorRef.current)
        setHistory(r)
        setLoad('ready')
      } catch (e) {
        if (!live) return
        if (!(e instanceof TalosClientError) || e.code !== 'mac_offline') {
          setHistory(EMPTY_HISTORY)
          return setLoad('error')
        }
        const reason = e instanceof SearchFallbackError ? e.reason : 'mac_offline'
        const saved = around(cachedList, threadId, messageId)
        rememberRow(anchorRef.current)
        setHistory(saved)
        if (!saved.messages.length && reason === 'timeout') return setLoad('error')
        setFallbackReason(reason)
        setLoad('offline')
      }
    })()
    return () => {
      live = false
    }
  }, [client, threadId, messageId, attempt])

  // An offline view asks for the anchor again when the Mac comes back.
  useEffect(() => {
    if (macOnline && load === 'offline') setAttempt((previous) => previous + 1)
  }, [macOnline, load])

  // Center and pulse once, even when the Mac replaces a saved window.
  useLayoutEffect(() => {
    if (!hasAnchor) return
    const el = anchorRef.current
    if (!el) return
    el.scrollIntoView?.({ block: 'center' })
    el.classList.add('highlight-pulse')
    const t = setTimeout(() => el.classList.remove('highlight-pulse'), 1200)
    return () => {
      clearTimeout(t)
      el.classList.remove('highlight-pulse')
    }
  }, [hasAnchor])

  // Keep the same row at its viewport offset through a correction or an older page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: restore only after the message rows have committed
  useLayoutEffect(() => {
    const list = listRef.current
    const anchor = scrollAnchor.current
    scrollAnchor.current = null
    if (!list || !anchor?.row.isConnected) return
    list.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top
  }, [msgs])

  const rememberRow = (row = listRef.current?.querySelector('[id^="ctx-"]')) => {
    if (row) scrollAnchor.current = { row, top: row.getBoundingClientRect().top }
  }

  const page = async (dir: 'older' | 'newer') => {
    if (cache) {
      const { list, from, to } = cache
      if (dir === 'older') {
        rememberRow()
        setHistory(cachedWindow(list, from - CACHE_PAGE_SIZE, to))
      } else {
        setHistory(cachedWindow(list, from, to + CACHE_PAGE_SIZE))
      }
      return true
    }
    const edge = dir === 'older' ? msgs[0] : msgs[msgs.length - 1]
    if (!edge || !client.search) return false
    setBusy(dir)
    setPageNote(null)
    setPageError(null)
    try {
      const r = await client.search.context(threadId, dir === 'older' ? { beforeId: edge.id } : { afterId: edge.id })
      if (dir === 'older') rememberRow()
      setHistory((cur) => {
        const seen = new Set(cur.messages.map((m) => m.id))
        const add = r.messages.filter((m) => !seen.has(m.id))
        return dir === 'older'
          ? { ...cur, messages: [...add, ...cur.messages], hasMore: r.hasMore }
          : { ...cur, messages: [...cur.messages, ...add], hasNewer: r.hasNewer }
      })
      return true
    } catch (e) {
      // The Mac's own refusal (clock off, update the app) is shown as it is; anything else says so and keeps the button:
      // a press that does nothing and shows nothing reads as the end of the conversation.
      const reason =
        e instanceof TalosClientError && e.code !== 'internal' && e.code !== 'mac_offline' && e.message
          ? e.message
          : null
      if (reason) setPageError(reason)
      else {
        const fallback =
          e instanceof SearchFallbackError
            ? e.reason
            : e instanceof TalosClientError && e.code === 'mac_offline'
              ? 'mac_offline'
              : null
        setPageNote({
          dir,
          text: fallback ? pageFallbackNote[fallback] : 'Could not load. Try again',
        })
      }
      return false
    } finally {
      setBusy(null)
    }
  }

  const cachedAnchor = cachedList?.find((m) => m.id === messageId && m.thread_id === threadId)
  const target = load === 'offline' ? cachedAnchor : load === 'ready' ? anchor : undefined
  // An owner message can appear locally while it is still being signed, before it joins the outbox.
  const unconfirmed =
    load === 'offline' && target?.author === 'owner' && target.seq === undefined && target.receipt === undefined
  const canReply =
    anchor &&
    target &&
    !pending &&
    !unconfirmed &&
    target.via !== 'share' &&
    !target.share_content &&
    target.receipt !== 'not_delivered' &&
    cachedAnchor?.receipt !== 'not_delivered'
  const reply = () => {
    if (!canReply) return
    useComposerStore.getState().setReplyTo(
      threadId,
      {
        id: target.id,
        author: target.author === 'owner' ? 'owner' : target.author === 'agent' ? 'agent' : 'other',
        excerpt: replyExcerpt(target.text ?? '', target.format) || 'An earlier message',
      },
      { focus: true },
    )
    latest()
  }

  let prevDay = ''
  const pictures = viewer ? picturesIn(msgs) : []
  const canPage = load === 'ready' || load === 'offline'
  const day = anchor && dayLabel(anchor.created_at)
  const when = day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : day
  return (
    <div className="relative flex h-full min-h-0 flex-col" data-testid="context-view">
      <BugCornerButton />
      <header
        className={cn(
          'flex shrink-0 items-center gap-1 pt-[env(safe-area-inset-top)]',
          phone ? 'frieze h-[calc(2.75rem+env(safe-area-inset-top))] px-1' : 'px-2',
        )}
      >
        <button
          type="button"
          aria-label="Back"
          onClick={back}
          className={cn(
            'grid size-11 shrink-0 place-items-center rounded-pill',
            phone ? 'hover:bg-chrome-hover' : 'hover:bg-surface-2',
          )}
        >
          <IconBack />
        </button>
        <div className={cn('flex min-w-0 flex-1 items-center gap-3', !phone && 'py-2.5')}>
          {!phone && thread && <ThreadIcon id={thread.id} icon={thread.icon} color={thread.color} size={40} />}
          <h1
            data-look-title
            className={cn('m-0 truncate font-display font-semibold leading-tight', phone ? 'text-base' : 'text-xl')}
          >
            {thread ? <ThreadName thread={thread} /> : 'Past conversation'}
          </h1>
        </div>
      </header>
      <div
        className="flex items-center justify-between gap-3 border-b border-line/60 bg-surface px-4 py-2 text-sm"
        role="status"
      >
        <span data-mask className="min-w-0 [overflow-wrap:anywhere]">
          {thread && when ? `From ${thread.name}, ${when}` : 'Showing a past conversation'}
        </span>
        <Button variant="ghost" className="shrink-0" onClick={latest}>
          Jump to latest
        </Button>
      </div>
      <div
        ref={listRef}
        className="min-h-0 flex-1 overflow-y-auto pt-2 pb-4"
        data-testid="context-list"
        data-pictures=""
      >
        {load === 'loading' && !hasAnchor && (
          <p role="status" className="m-0 px-4 py-6 text-text-2">
            Loading…
          </p>
        )}
        {load === 'missing' && (
          <p role="status" className="m-0 px-4 py-6 text-text-2">
            That message is no longer on your Mac.
          </p>
        )}
        {load === 'error' && (
          <div className="flex items-center gap-2 px-4 py-6 text-text-2">
            <p role="alert" className="m-0">
              Couldn't load that conversation.
            </p>
            <Button
              variant="ghost"
              onClick={() => {
                setLoad('loading')
                setAttempt((previous) => previous + 1)
              }}
            >
              Retry
            </Button>
          </div>
        )}
        {load === 'offline' && (
          <div className="flex items-center gap-2 px-4 py-3 text-sm text-text-2">
            <p role="status" className="m-0">
              {msgs.length
                ? cachedHistoryNote[fallbackReason]
                : fallbackReason === 'socket_offline'
                  ? "You're offline. Try again when you're back online."
                  : macWords('Your Mac is offline. This conversation lives there.')}
            </p>
            <Button variant="ghost" onClick={() => setAttempt((previous) => previous + 1)}>
              Retry
            </Button>
          </div>
        )}
        {pageError && (
          <p role="alert" data-testid="context-page-error" className="m-0 px-4 py-2 text-center text-sm text-text-2">
            {pageError}
          </p>
        )}
        {pageNote?.dir === 'older' && (
          <p role="alert" data-testid="context-page-note" className="m-0 px-4 py-2 text-center text-sm text-text-2">
            {pageNote.text}
          </p>
        )}
        {hasMore && canPage && (
          <div className="flex justify-center py-2">
            <Button variant="ghost" onClick={() => void page('older')} disabled={busy !== null}>
              {busy === 'older' ? 'Loading…' : 'Older'}
            </Button>
          </div>
        )}
        {msgs.map((m) => {
          const day = dayLabel(m.created_at)
          const sep = day !== prevDay
          prevDay = day
          return (
            <Fragment key={m.id}>
              {sep && (
                <div className="flex items-center gap-3 px-4 py-3 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
                  <span aria-hidden="true" className="h-px flex-1 bg-line" />
                  {day}
                  <span aria-hidden="true" className="h-px flex-1 bg-line" />
                </div>
              )}
              <div
                id={`ctx-${m.id}`}
                inert={load === 'loading'}
                ref={m.id === messageId ? anchorRef : undefined}
                data-anchor={m.id === messageId ? 'true' : undefined}
              >
                <RowErrorBoundary resetKey={rowRevision(m)}>
                  <MessageView
                    message={m}
                    cards={cards}
                    inbox={NONE}
                    onOpenImage={openViewer}
                    onOpenItem={() => {}}
                    answerer={answerer}
                  />
                </RowErrorBoundary>
              </div>
            </Fragment>
          )
        })}
        {pageNote?.dir === 'newer' && (
          <p role="alert" data-testid="context-page-note" className="m-0 px-4 py-2 text-center text-sm text-text-2">
            {pageNote.text}
          </p>
        )}
        {hasNewer && canPage && (
          <div className="flex justify-center py-2">
            <Button variant="ghost" onClick={() => void page('newer')} disabled={busy !== null}>
              {busy === 'newer' ? 'Loading…' : 'Newer'}
            </Button>
          </div>
        )}
        {canReply && (
          <div className="flex justify-center gap-2 py-3">
            <Button variant="outline" onClick={reply}>
              Reply in thread
            </Button>
          </div>
        )}
      </div>
      <ImageViewer
        att={viewer}
        onClose={closeViewer}
        pictures={pictures}
        unread={{ before: hasMore, after: hasNewer }}
        more={(d) =>
          canPage && busy === null && (d < 0 ? hasMore : hasNewer) ? page(d < 0 ? 'older' : 'newer') : undefined
        }
        list={listRef}
      />
    </div>
  )
}
