// D18: a tap-to-jump banner when a reply lands in a thread other than the one on screen. Pushes are skipped while the
// owner is active on a screen, so this is the only signal. It reads new agent replies and their unread increments from
// the client store.
import { MsgId } from '@talos-app/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useMatch, useNavigate, useSearchParams } from 'react-router'
import { type ClientState, useTalosClient } from '../../lib/client.ts'
import { holdReply, onHeldToast, setViewingThread } from '../../lib/native/companionReplies.ts'
import { IconClose } from '../../ui/icons.tsx'
import { Toast, ToastAction, ToastClose, ToastDescription, ToastTitle } from '../../ui/toast.tsx'
import { type Banner, watchForBanner } from './bannerWatch.ts'
import { watchHeaderEnd } from './headerEnd.ts'

/** The words without markup, read by the parser that draws messages: it is fetched for the first banner, not at the start. */
async function plainWords(b: Banner): Promise<string> {
  const words = b.format === 'markdown' ? await import('../../lib/markdownWords.ts').catch(() => null) : null
  const text = words?.oneLine(b.snippet, 'markdown') ?? b.snippet.replace(/\s+/g, ' ').trim()
  return text.slice(0, 90) || 'New reply'
}

export function ThreadBanner() {
  const client = useTalosClient()
  const nav = useNavigate()
  const onThread = useMatch('/t/:thread')
  const onCard = useMatch('/card/:id')
  const [params] = useSearchParams()
  const onScreenThread = MsgId.safeParse(params.get('m')).success ? null : (onThread?.params.thread ?? null)
  // the thread on screen: /t/:thread (not its history at ?m=), or the thread of the card on /card/:id (CardScreen renders that thread's view)
  const viewing = useRef<string | null>(null)
  const cardId = onCard?.params.id ?? null
  viewing.current = onScreenThread
  const viewingCard = useRef<string | null>(null)
  viewingCard.current = cardId
  const [banner, setBanner] = useState<Banner | null>(null)

  const onScreen = useCallback(
    (st: ClientState): string | null =>
      viewing.current ?? st.cards.find((c) => c.id === viewingCard.current)?.thread_id ?? null,
    [],
  )

  // A toast is read aloud once, as it appears: its words are there first. A newer reply, or the thread opened meanwhile, wins.
  const newest = useRef<string | null>(null)
  const show = useCallback(
    (b: Banner) => {
      newest.current = b.key
      void plainWords(b).then((snippet) => {
        if (newest.current === b.key && onScreen(client.store.getState()) !== b.threadId) setBanner({ ...b, snippet })
      })
    },
    [client, onScreen],
  )
  useEffect(() => {
    const off = watchForBanner(client.store, onScreen, show, Date.now, holdReply)
    return () => {
      off()
      newest.current = null
    }
  }, [client, onScreen, show])

  // The Mac companion is told which thread is on screen (and drops what it holds for it); a reply it held and did not show
  // comes back here as a toast when he stops or the shell is lost.
  useEffect(() => onHeldToast(show), [show])
  useEffect(() => {
    const push = () =>
      setViewingThread(onScreenThread ?? client.store.getState().cards.find((c) => c.id === cardId)?.thread_id ?? null)
    push()
    const off = client.store.subscribe(push)
    return () => {
      off()
      setViewingThread(null)
    }
  }, [client, onScreenThread, cardId])

  // the owner arrived at the thread the banner points to (by the banner or any other way): it has done its job
  useEffect(() => {
    if (onScreenThread !== null) setBanner((b) => (b?.threadId === onScreenThread ? null : b))
  }, [onScreenThread])

  const shown = banner !== null
  useLayoutEffect(() => (shown ? watchHeaderEnd() : undefined), [shown])
  if (!banner) return null
  return (
    <Toast
      key={banner.key}
      open
      duration={7000}
      onOpenChange={(o) => {
        if (!o) setBanner(null)
      }}
      data-testid="thread-banner"
      className="pointer-events-auto flex items-center gap-1 p-1 shadow-lg"
    >
      <ToastAction
        altText={`Open ${banner.name}`}
        data-testid="thread-banner-open"
        onClick={() => nav(`/t/${banner.threadId}`)}
        className="min-h-11 min-w-0 flex-1 rounded-button px-2 py-1 text-left"
      >
        <ToastTitle data-mask className="block truncate">
          {banner.name}
        </ToastTitle>
        <ToastDescription data-mask className="block truncate">
          {banner.snippet}
        </ToastDescription>
      </ToastAction>
      <ToastClose
        aria-label="Dismiss"
        className="grid size-11 shrink-0 place-items-center rounded-pill text-text-2 hover:bg-surface-2"
      >
        <IconClose />
      </ToastClose>
    </Toast>
  )
}
