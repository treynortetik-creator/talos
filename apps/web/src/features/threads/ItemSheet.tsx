// Inbox item sheet (8.2 `/t/inbox`): title, summary, source link (only if it passes HttpsUrl), related card and the
// actions. All hook-origin text is rendered as plain text.

import { HttpsUrl, type InboxItemT, withoutMentions } from '@talos-app/protocol'
import { Suspense, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { getPlatform } from '../../lib/platform.ts'
import { Button, Sheet, SheetContent, SheetDescription, SheetTitle } from '../../ui/index.ts'
import { awaitsOwner } from '../cards/logic.ts'
import { useRelayNow } from '../cards/util.ts'
import { prefillComposer } from '../composer/composerStore.ts'
import { openLinkLabel } from '../inbox/logic.ts'
import { SnoozeUntil } from '../inbox/SnoozeUntil.tsx'
import { untilWords } from '../inbox/snoozeTimes.ts'
import { offerUndo } from '../inbox/undo.tsx'
import { CardView } from '../registry.ts'
import { showThread } from './showThread.ts'
import { useAgentName, useThreadName } from './useThreads.ts'

export function ItemSheet({ item: opened, onClose }: { item: InboxItemT | null; onClose: () => void }) {
  // The caller's row is a snapshot; the store's row is current. Actions use the current row, and an item that is
  // finished elsewhere while the sheet is open closes it (calling onClose so the caller forgets it too). A row that was
  // already done when tapped still opens: the timeline shows every item.
  const navigate = useNavigate()
  const live = useTalos((s) => (opened ? s.inbox.find((i) => i.id === opened.id) : undefined))
  const item = live ?? opened
  const seen = useRef<{ id: string; state: string } | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const state = item?.state
  const openedId = opened?.id
  useEffect(() => {
    if (!openedId || !state) {
      seen.current = null
      return
    }
    const prev = seen.current
    seen.current = { id: openedId, state }
    if (prev?.id === openedId && prev.state !== 'done' && state === 'done') onCloseRef.current()
  }, [openedId, state])
  const client = useTalosClient()
  const agent = useAgentName()
  const config = useTalos((s) => s.config)
  const card = useTalos((s) => (item?.card_id ? s.cards.find((c) => c.id === item.card_id) : undefined))
  const threadName = useThreadName(card?.thread_id)
  // While the card waits, its own button is the filled one: Done files the item away with the reply still unsent.
  const now = useRelayNow()
  const cardWaits = card !== undefined && awaitsOwner(card, now)
  const snooze = (item: InboxItemT, until: number) => {
    void client.updateInbox(item.id, { state: 'snoozed', snoozeUntil: new Date(until).toISOString() })
    offerUndo(item, 'snoozed', untilWords(until, Date.now(), config?.timezone ?? 'UTC'))
    onClose()
  }
  const safeUrl = item?.url && HttpsUrl.safeParse(item.url).success ? item.url : null
  return (
    <Sheet open={item !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent aria-describedby={undefined}>
        {item && (
          <div className="flex flex-col gap-3">
            <SheetTitle className="m-0 text-lg font-semibold [overflow-wrap:anywhere]">{item.title}</SheetTitle>
            <SheetDescription className="m-0 text-text-2 [overflow-wrap:anywhere]">{item.summary}</SheetDescription>
            {item.agent_summary && <p className="m-0 [overflow-wrap:anywhere]">{item.agent_summary}</p>}
            {safeUrl && (
              <Button variant="outline" onClick={() => getPlatform().openExternal(safeUrl)}>
                <span className="min-w-0 [overflow-wrap:anywhere]">{openLinkLabel(safeUrl)}</span>
              </Button>
            )}
            {card && (
              <Suspense fallback={null}>
                <CardView card={card} threadName={threadName} inline />
              </Suspense>
            )}
            <div className="flex flex-wrap gap-2">
              {item.state !== 'done' && (
                <>
                  <Button
                    variant={cardWaits ? 'outline' : 'primary'}
                    onClick={() => {
                      void client.updateInbox(item.id, { state: 'done' })
                      offerUndo(item, 'done')
                      onClose()
                    }}
                  >
                    Done
                  </Button>
                  <SnoozeUntil inbox onPick={(until) => snooze(item, until)} />
                </>
              )}
              <Button
                variant="outline"
                onClick={() => {
                  const target = item.thread || config?.default_thread || 'general'
                  prefillComposer(target, `re: ${withoutMentions(item.title)}`, 'append')
                  showThread(navigate, target)
                  onClose()
                }}
              >
                Ask {agent}
              </Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}
