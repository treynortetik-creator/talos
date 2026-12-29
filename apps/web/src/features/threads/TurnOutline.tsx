// Ported from t3code apps/web/src/components/chat/TimelineMinimap.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import { type MouseEvent, type RefObject, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { clockTime, dayLabel } from '../../lib/format.ts'
import { Button } from '../../ui/button.tsx'
import { IconChevronUp, IconClose, IconTurnOutline } from '../../ui/icons.tsx'
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from '../../ui/sheet.tsx'
import { placeBox } from './farRows.ts'
import type { Turn } from './outlineTurns.ts'
import { markOwnerScroll } from './ownerScroll.ts'

function Preview({ turn }: { turn: Turn }) {
  return (
    <>
      <span className="block truncate text-sm font-semibold">{turn.prompt}</span>{' '}
      {turn.answer && <span className="mt-1 line-clamp-3 text-sm text-text-2">{turn.answer}</span>}
    </>
  )
}

export function TurnOutline({
  turns,
  left,
  onSelect,
  scrollRef,
  header,
  onOpener,
}: {
  turns: Turn[]
  /** So many of the oldest rows are not drawn yet (newestFirst.ts). */
  left: number
  onSelect: (id: string) => void
  scrollRef: RefObject<HTMLDivElement | null>
  /** Where the "Browse turns" button is drawn; none while a header has folded it into its menu. */
  header: HTMLElement | null | undefined
  /** Told how to open the turn list from a menu: null while there is nothing to browse. */
  onOpener?: ((open: (() => void) | null) => void) | undefined
}) {
  const [activeId, setActive] = useState<string | null>(null)
  const [listOpen, setListOpen] = useState(false)
  const browsable = turns.length > 1
  useEffect(() => {
    onOpener?.(browsable ? () => setListOpen(true) : null)
    return () => onOpener?.(null)
  }, [browsable, onOpener])
  const toolbar = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ first: 0, last: 0, current: 0 })
  useEffect(() => {
    const rail = toolbar.current
    const el = scrollRef.current
    if (!rail || !el) return
    const byId = new Map(
      Array.from(el.querySelectorAll<HTMLElement>('[data-msg-id]'), (node) => [node.dataset.msgId, node]),
    )
    const prompts = turns.map((turn) => byId.get(turn.id))
    const drawn = prompts.findIndex(Boolean)
    // what is not drawn yet stands above all that is
    const from = left === 0 ? 0 : drawn < 0 ? prompts.length : drawn
    // Last prompt above a viewport edge. Only read logarithmically many row positions while scrolling.
    const at = (edge: number) => {
      let low = from
      let high = prompts.length
      while (low < high) {
        const mid = (low + high) >>> 1
        const prompt = prompts[mid]
        if ((prompt ? placeBox(prompt).getBoundingClientRect().top : Infinity) <= edge) low = mid + 1
        else high = mid
      }
      return Math.max(0, low - 1)
    }
    const update = () => {
      const rect = el.getBoundingClientRect()
      const first = at(rect.top + 1)
      const last = at(rect.bottom)
      const current = el.scrollHeight - el.clientHeight - el.scrollTop <= 1 ? turns.length - 1 : first
      setView((prev) =>
        prev.first === first && prev.last === last && prev.current === current ? prev : { first, last, current },
      )
    }
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return
      event.preventDefault()
      markOwnerScroll()
      el.scrollTop += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1)
    }
    update()
    el.addEventListener('scroll', update, { passive: true })
    rail.addEventListener('wheel', wheel, { passive: false })
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null
    observer?.observe(el)
    return () => {
      el.removeEventListener('scroll', update)
      rail.removeEventListener('wheel', wheel)
      observer?.disconnect()
    }
  }, [turns, left, scrollRef])
  const index = turns.findIndex((turn) => turn.id === activeId)
  const active = turns[index]
  // the phone's search asks for the turns as a plain list in its Conversation tab, newest first
  if (header?.dataset.turns === 'list') {
    const today = dayLabel(new Date().toISOString())
    return createPortal(
      turns.toReversed().map((turn) => {
        const day = dayLabel(turn.at)
        return (
          <button
            key={turn.id}
            type="button"
            data-testid="turn-row"
            className="flex min-h-11 w-full items-start gap-3 border-b border-line/60 px-4 py-3 text-left"
            onClick={() => onSelect(turn.id)}
          >
            <span className="min-w-0 flex-1">
              <Preview turn={turn} />
            </span>
            <span className="shrink-0 text-xs text-text-2">{day === today ? clockTime(turn.at) : day}</span>
          </button>
        )
      }),
      header,
    )
  }
  if (!browsable) return null
  const last = turns.length - 1
  // In a long thread the marks group together. Every turn is still reachable by pointer or key.
  const marks = Math.min(turns.length, 40)
  const mark = Math.round((index / last) * (marks - 1))
  const point = (e: MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    return turns[Math.max(0, Math.min(last, Math.round(((e.clientY - rect.top) / rect.height) * last)))]
  }
  return (
    <>
      <div
        role="toolbar"
        aria-label="Conversation turns"
        className="group absolute left-1 top-1/2 z-10 hidden w-7 -translate-y-1/2 md:block"
        style={{ height: `min(${Math.max(24, (marks - 1) * 9)}px, 70%)` }}
        ref={toolbar}
      >
        {([-1, 1] as const).map((delta) => {
          const turn = turns[view.current + delta]
          return (
            <button
              key={delta}
              type="button"
              disabled={!turn}
              aria-label={delta < 0 ? 'Previous turn' : 'Next turn'}
              className={`absolute grid h-6 w-6 place-items-center rounded-button bg-surface text-text-2 opacity-0 hover:bg-surface-2 group-hover:opacity-100 group-focus-within:opacity-100 disabled:invisible ${delta < 0 ? 'bottom-full mb-1' : 'top-full mt-1 rotate-180'}`}
              onClick={() => {
                if (turn) {
                  onSelect(turn.id)
                }
              }}
            >
              <IconChevronUp width={16} height={16} />
            </button>
          )
        })}
        <button
          type="button"
          aria-label={`Jump to message: ${active?.prompt ?? 'User message'}`}
          className="absolute inset-0 cursor-pointer rounded-sm focus-visible:outline-focus"
          aria-description={active?.answer || undefined}
          onMouseMove={(e) => setActive(point(e)?.id ?? null)}
          onMouseLeave={() => setActive(null)}
          onFocus={() => setActive(turns[view.current]?.id ?? turns[0]?.id ?? null)}
          onBlur={() => setActive(null)}
          onClick={(e) => {
            const chosen = e.detail ? point(e) : active
            if (chosen) onSelect(chosen.id)
            if (e.detail) e.currentTarget.blur()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              setActive(null)
              return
            }
            const position = {
              Home: 0,
              End: last,
              ArrowDown: Math.min(last, index + 1),
              ArrowUp: Math.max(0, index - 1),
            }[e.key]
            if (position !== undefined) {
              e.preventDefault()
              setActive(turns[position]?.id ?? null)
            }
            if (active && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault()
              onSelect(active.id)
            }
          }}
        >
          {Array.from({ length: marks }, (_, i) => (
            <span
              key={turns[Math.round((i * last) / (marks - 1))]?.id}
              aria-hidden="true"
              className="pointer-events-none absolute left-1 h-0.5 origin-left rounded-full bg-text-2 transition-transform"
              style={{
                top: `${(100 * i) / (marks - 1)}%`,
                width: 24,
                opacity:
                  (active && i === mark) ||
                  (i >= Math.round((view.first / last) * (marks - 1)) &&
                    i <= Math.round((view.last / last) * (marks - 1)))
                    ? 1
                    : 0.5,
                transform: `scaleX(${active ? ([1, 0.67, 0.42][Math.abs(i - mark)] ?? 0.33) : 0.33})`,
              }}
            />
          ))}
          {active && (
            <span
              className="pointer-events-none absolute left-8 w-80 -translate-y-1/2 rounded-card border border-line bg-surface p-3 text-left text-text shadow-lg"
              style={{ top: `${(100 * index) / last}%` }}
            >
              <Preview turn={active} />
            </span>
          )}
        </button>
      </div>
      <Sheet open={listOpen} onOpenChange={setListOpen}>
        {header &&
          createPortal(
            <SheetTrigger asChild>
              <button
                type="button"
                aria-label="Browse turns"
                title="Browse turns"
                className="grid size-11 shrink-0 place-items-center rounded-pill text-on-chrome hover:bg-chrome-hover md:text-text-2 md:hover:bg-surface-2"
              >
                <IconTurnOutline width={20} height={20} />
              </button>
            </SheetTrigger>,
            header,
          )}
        <SheetContent
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => {
            // opened from the header's menu: there is no button of its own to go back to
            if (header) return
            e.preventDefault()
            document.querySelector<HTMLElement>('[data-thread-menu]')?.focus()
          }}
        >
          <div className="flex items-center justify-between">
            <SheetTitle className="text-lg font-semibold">Conversation turns</SheetTitle>
            <SheetClose asChild>
              <Button variant="ghost" aria-label="Close">
                <IconClose />
              </Button>
            </SheetClose>
          </div>
          {turns.map((turn) => (
            <SheetClose key={turn.id} asChild>
              <button
                type="button"
                className="block min-h-11 w-full rounded-button px-2 py-3 text-left hover:bg-surface-2 focus-visible:outline-focus"
                onClick={() => onSelect(turn.id)}
              >
                <Preview turn={turn} />
              </button>
            </SheetClose>
          ))}
        </SheetContent>
      </Sheet>
    </>
  )
}
