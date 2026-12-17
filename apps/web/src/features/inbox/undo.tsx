// Undo for Done and Snooze (audit D35), shared by every place that can do either: the inbox, a thread's item sheet and
// event rows, and Home's menu. One offer at a time; a second Done replaces the first.
import type { InboxItemT } from '@talos-app/protocol'
import { useEffect } from 'react'
import { create } from 'zustand'
import { announce, cancelAnnouncement } from '../../lib/announce.ts'
import { ANNOUNCE, SOURCE } from '../../lib/announceText.ts'
import { useApprovalOpen } from '../../lib/approvalOpen.ts'
import { useTalosClient } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { Button } from '../../ui/index.ts'
import { restoreInboxItem, UNDO_MS, undoTarget } from './done.ts'

type Offer = { item: InboxItemT; kind: 'done' | 'snoozed'; expiresAt: number }
const useUndoStore = create<{ offer: Offer | null }>(() => ({ offer: null }))

/** `item` is the row as it was BEFORE the change, so Undo can put back what it was (an unread item stays unread). */
export const offerUndo = (item: InboxItemT, kind: Offer['kind']) => {
  useUndoStore.setState({ offer: { item, kind, expiresAt: Date.now() + UNDO_MS } })
  // The strip appears already filled, which a screen reader skips: the announcer says it instead (so the strip has no live role).
  announce(kind === 'done' ? ANNOUNCE.markedDone : ANNOUNCE.snoozed, SOURCE.inboxUndo)
}
export const clearUndo = () => {
  useUndoStore.setState({ offer: null })
  cancelAnnouncement(SOURCE.inboxUndo) // the offer is over: what was said about it no longer applies
}

export function UndoStrip({ floating = false }: { floating?: boolean }) {
  const client = useTalosClient()
  const offer = useUndoStore((s) => s.offer)
  const approving = useApprovalOpen() // the approval sheet owns the screen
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
  if (!offer || approving) return null
  const { item, kind } = offer
  return (
    <div
      data-testid="inbox-undo"
      className={cn(
        'z-40 flex items-center gap-3 rounded-card border border-line bg-surface-2 p-2 pl-3 text-sm text-text',
        floating ? 'fixed inset-x-4 top-[calc(env(safe-area-inset-top)+0.5rem)] mx-auto max-w-3xl' : 'sticky top-0',
      )}
    >
      <span className="min-w-0 flex-1 truncate">
        {kind === 'done' ? 'Marked done' : 'Snoozed'}: {item.title}
      </span>
      <Button
        variant="outline"
        onClick={() => {
          clearUndo()
          void restoreInboxItem(client, item, { to: undoTarget(item) })
        }}
      >
        Undo
      </Button>
    </div>
  )
}
