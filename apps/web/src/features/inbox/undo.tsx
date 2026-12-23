// Undo for Done and Snooze (audit D35), shared by every place that can do either: the inbox, a thread's item sheet and
// event rows, and Home's menu (for a thread or a card as well). One offer at a time; a second Done replaces the first.
import type { InboxItemT } from '@talos-app/protocol'
import { useEffect } from 'react'
import { create } from 'zustand'
import { announce, cancelAnnouncement } from '../../lib/announce.ts'
import { ANNOUNCE, SOURCE, snoozedUntil } from '../../lib/announceText.ts'
import { useApprovalOpen } from '../../lib/approvalOpen.ts'
import { type TalosClient, useTalosClient } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { Button } from '../../ui/index.ts'
import { restoreInboxItem, UNDO_MS, undoTarget } from './done.ts'

type Offer = {
  id: string
  title: string
  kind: 'done' | 'snoozed'
  /** When a snoozed thing comes back, in words. */
  until?: string | undefined
  undo: (client: TalosClient) => void
  expiresAt: number
}
const useUndoStore = create<{ offer: Offer | null }>(() => ({ offer: null }))

/** `item` is the row as it was BEFORE the change, so Undo can put back what it was (an unread item stays unread). */
export const offerUndo = (item: InboxItemT, kind: Offer['kind'], until?: string) =>
  offer({
    id: item.id,
    title: item.title,
    kind,
    until,
    undo: (client) => void restoreInboxItem(client, item, { to: undoTarget(item) }),
  })
/** The same for a thread or a card snoozed on Home, which `undo` puts back. */
export const offerSnoozeUndo = (o: { id: string; title: string; until: string; undo: () => void }) =>
  offer({ ...o, kind: 'snoozed' })

function offer(o: Omit<Offer, 'expiresAt'>) {
  useUndoStore.setState({ offer: { ...o, expiresAt: Date.now() + UNDO_MS } })
  // The strip appears already filled, which a screen reader skips: the announcer says it instead (so the strip has no live role).
  const said = o.kind === 'done' ? ANNOUNCE.markedDone : o.until ? snoozedUntil(o.until) : ANNOUNCE.snoozed
  announce(said, SOURCE.inboxUndo)
}
export const clearUndo = () => {
  useUndoStore.setState({ offer: null })
  cancelAnnouncement(SOURCE.inboxUndo) // the offer is over: what was said about it no longer applies
}

/** `id` was changed again since: an offer still open for it would undo the wrong thing. */
export const clearUndoFor = (id: string) => {
  if (useUndoStore.getState().offer?.id === id) clearUndo()
}

/** Whether the strip is on screen: the approval sheet owns the screen while it is open. */
export function useUndoShown(): boolean {
  const offered = useUndoStore((s) => s.offer !== null)
  const approving = useApprovalOpen()
  return offered && !approving
}

/**
 * Lies over the page and moves nothing, so the next row stays under the finger. In a thread it sits above the message box, in a
 * zero-height `relative` row (ThreadScreen). `floating` is Home's: fixed above the Ask button and the tab bar, centred on the
 * column beside the sidebar.
 */
export function UndoStrip({ floating = false }: { floating?: boolean }) {
  const client = useTalosClient()
  const offer = useUndoStore((s) => s.offer)
  const shown = useUndoShown()
  useEffect(() => {
    if (!offer) return
    const expire = () => (useUndoStore.getState().offer === offer ? clearUndo() : undefined)
    // The window ends at a fixed time, so a screen opened after it discards the offer and one opened during it waits only what is left.
    const left = offer.expiresAt - Date.now()
    if (left <= 0) {
      expire()
      return
    }
    const t = setTimeout(expire, left)
    return () => clearTimeout(t)
  }, [offer])
  if (!offer || !shown) return null
  const { title, kind, until, undo } = offer
  const did = kind === 'done' ? 'Marked done' : until ? `Snoozed until ${until}` : 'Snoozed'
  return (
    <div
      data-testid="inbox-undo"
      className={cn(
        'z-40 mx-auto flex items-center gap-3 rounded-card border border-line bg-surface-2 p-2 pl-3 text-sm text-text shadow-lg',
        floating
          ? 'fixed inset-x-4 bottom-[calc(9.25rem+env(safe-area-inset-bottom))] max-w-[728px] md:bottom-20 md:left-[calc(var(--sidebar-w)+1rem)]'
          : 'absolute inset-x-3 bottom-2',
      )}
    >
      <span className="min-w-0 flex-1 truncate">
        {did}: {title}
      </span>
      <Button
        variant="outline"
        onClick={() => {
          clearUndo()
          undo(client)
        }}
      >
        Undo
      </Button>
    </div>
  )
}
