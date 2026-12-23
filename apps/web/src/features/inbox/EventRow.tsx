// One inbox row. Everything that came from a hook is rendered as plain React text: never HTML, never markdown.
import type { InboxItemT } from '@talos-app/protocol'
import { type PointerEvent, useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { shortAge } from '../../lib/format.ts'
import { cn } from '../../ui/cn.ts'
import { IconClock } from '../../ui/icons.tsx'
import { Button, Sheet, SheetContent, SheetTitle } from '../../ui/index.ts'
import { useNow } from '../cards/util.ts'
import type { EventRowProps } from '../contracts.ts'
import { SnoozeUntil } from './SnoozeUntil.tsx'
import { untilWords } from './snoozeTimes.ts'
import { SourceAvatar } from './sourceIcon.tsx'
import { offerUndo } from './undo.tsx'

const SWIPE_PX = 80
const START_PX = 8

export function sourceLabel(item: InboxItemT): string {
  return item.source.replace(/_/g, ' ')
}

/** A swipe to Done, or to Snooze and a choice of when, offers Undo wherever the row sits (the inbox or a thread). */
export function EventRow({ item, onOpen }: EventRowProps) {
  const client = useTalosClient()
  const tz = useTalos((s) => s.config?.timezone ?? 'UTC')
  const now = useNow(60_000)
  // Keep the distance with its press so pointerup sees the last move even before React renders it.
  const drag = useRef<{ x: number; y: number; id: number; dx: number } | null>(null)
  const moved = useRef(false)
  const [dx, setDx] = useState(0)
  const [choosing, setChoosing] = useState(false)

  const done = () => {
    void client.updateInbox(item.id, { state: 'done' })
    offerUndo(item, 'done')
  }
  const snooze = (until: number) => {
    setChoosing(false)
    void client.updateInbox(item.id, { state: 'snoozed', snoozeUntil: new Date(until).toISOString() })
    offerUndo(item, 'snoozed', untilWords(until, Date.now(), tz))
  }

  const down = (e: PointerEvent) => {
    e.currentTarget.setPointerCapture?.(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId, dx: 0 }
    moved.current = false
    setDx(0)
  }
  const cancel = (e: PointerEvent) => {
    if (drag.current?.id !== e.pointerId) return
    drag.current = null
    setDx(0)
  }
  const move = (e: PointerEvent) => {
    const s = drag.current
    if (!s || s.id !== e.pointerId) return
    if (e.pointerType === 'mouse' && e.buttons === 0) return cancel(e)
    const x = e.clientX - s.x
    if (!moved.current && (Math.abs(x) < START_PX || Math.abs(e.clientY - s.y) > Math.abs(x))) return
    moved.current = true
    s.dx = Math.max(-160, Math.min(160, x))
    setDx(s.dx)
  }
  const end = (e: PointerEvent) => {
    const s = drag.current
    if (!s || s.id !== e.pointerId) return
    cancel(e)
    if (s.dx >= SWIPE_PX) done()
    else if (s.dx <= -SWIPE_PX) setChoosing(true)
  }

  const agentSummary = item.agent_summary
  return (
    <li className="relative overflow-hidden border-b border-line" data-event-id={item.id}>
      <div aria-hidden className="absolute inset-0 flex items-center justify-between px-4 text-sm font-medium">
        <span className="text-ok">✓ Done</span>
        <span className="flex items-center gap-1 text-accent-text">
          Snooze
          <IconClock width={16} height={16} />
        </span>
      </div>
      <button
        type="button"
        className={cn(
          'relative flex min-h-16 w-full touch-pan-y items-start gap-3 bg-surface px-3 py-2 text-left select-none',
          dx === 0 && 'transition-transform duration-[var(--dur-1)] ease-talos',
        )}
        style={{ transform: `translateX(${dx}px)` }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onClick={() => {
          if (moved.current) {
            moved.current = false
            return
          }
          onOpen?.(item)
        }}
      >
        <SourceAvatar source={item.source} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn('truncate text-text', item.state === 'new' && 'font-medium')}>{item.title}</span>
            <span className="shrink-0 rounded-pill bg-surface-2 px-2 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2">
              {sourceLabel(item)}
            </span>
          </span>
          {agentSummary ? (
            <span className="block text-sm text-text">
              <span aria-hidden>✦ </span>
              <span className="sr-only">Summary from the agent: </span>
              {agentSummary}
            </span>
          ) : (
            <span className="block text-sm text-text-2">{item.summary}</span>
          )}
        </span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-text-2">{shortAge(item.ts, now)}</span>
      </button>
      {/* one finished elsewhere meanwhile has nothing left to snooze */}
      <Sheet open={choosing && item.state !== 'done'} onOpenChange={setChoosing}>
        <SheetContent aria-describedby={undefined} className="space-y-1">
          <SheetTitle className="truncate text-sm text-text-2">{item.title}</SheetTitle>
          <SnoozeUntil inbox opened onPick={snooze} />
          <Button variant="ghost" className="w-full" onClick={() => setChoosing(false)}>
            Close
          </Button>
        </SheetContent>
      </Sheet>
    </li>
  )
}
