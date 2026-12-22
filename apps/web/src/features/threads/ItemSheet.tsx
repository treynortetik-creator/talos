// Inbox item sheet (8.2 `/t/inbox`): title, summary, source link (only if it passes HttpsUrl), related card and the
// actions. All hook-origin text is rendered as plain text.

import { HttpsUrl, type InboxItemT } from '@talos-app/protocol'
import { Suspense, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { getPlatform } from '../../lib/platform.ts'
import { Button, Sheet, SheetContent, SheetDescription, SheetTitle } from '../../ui/index.ts'
import { prefillComposer } from '../composer/composerStore.ts'
import { snoozeUntil } from '../inbox/logic.ts'
import { offerUndo } from '../inbox/undo.tsx'
import { CardView } from '../registry.ts'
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
                Open source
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
                    onClick={() => {
                      void client.updateInbox(item.id, { state: 'done' })
                      offerUndo(item, 'done')
                      onClose()
                    }}
                  >
                    Done
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      void client.updateInbox(item.id, {
                        state: 'snoozed',
                        snoozeUntil: snoozeUntil(
                          new Date(),
                          config?.timezone ?? 'UTC',
                          config?.quiet_window ?? null,
                        ).toISOString(),
                      })
                      offerUndo(item, 'snoozed')
                      onClose()
                    }}
                  >
                    Snooze
                  </Button>
                </>
              )}
              <Button
                variant="outline"
                onClick={() => {
                  const target = item.thread || config?.default_thread || 'general'
                  prefillComposer(target, `re: ${item.title}`, 'append')
                  navigate(`/t/${target}`)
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
