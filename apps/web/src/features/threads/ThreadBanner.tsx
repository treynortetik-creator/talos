// D18: a tap-to-jump banner when a reply lands in a thread other than the one on screen. Pushes are skipped while the
// owner is active on a screen, so this is the only signal. It reads new agent replies and their unread increments from
// the client store.
import { MsgId } from '@talos-app/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useMatch, useNavigate, useSearchParams } from 'react-router'
import { useApprovalOpen } from '../../lib/approvalOpen.ts'
import { type ClientState, useTalosClient } from '../../lib/client.ts'
import { holdReply, onHeldToast, setViewingThread } from '../../lib/native/companionReplies.ts'
import { IconClose } from '../../ui/icons.tsx'
import { Toast, ToastAction, ToastClose, ToastDescription, ToastTitle } from '../../ui/toast.tsx'
import { type Banner, watchForBanner } from './bannerWatch.ts'
import { watchHeaderEnd } from './headerEnd.ts'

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

  useEffect(() => watchForBanner(client.store, onScreen, setBanner, Date.now, holdReply), [client, onScreen])

  // The Mac companion is told which thread is on screen (and drops what it holds for it); a reply it held and did not show
  // comes back here as a toast when he stops or the shell is lost.
  useEffect(() => onHeldToast(setBanner), [])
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

  const approving = useApprovalOpen() // the approval sheet owns the screen: the banner waits (it shows once the sheet closes)
  const shown = banner !== null && !approving
  useLayoutEffect(() => (shown ? watchHeaderEnd() : undefined), [shown])
  if (!banner || approving) return null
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
