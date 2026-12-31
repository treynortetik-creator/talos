// The one bubble hints use (hints.ts says when and where): a sentence with a pointer at its thing and "Got it". It takes no focus,
// blocks nothing, and goes by itself after 20 s, on Escape, when the feature is used or the thing it points at is gone.
import { ownValue } from '@talos-app/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { announce } from '../../lib/announce.ts'
import { useTalos } from '../../lib/client.ts'
import { Button } from '../../ui/index.ts'
import { canDrawOn } from '../composer/ComposerChips.tsx'
import { useComposerStore } from '../composer/composerStore.ts'
import { focusBox } from '../threads/quote.ts'
import { useCanStartSideChat } from '../threads/subThreads.ts'
import { useThreadState } from '../threads/WorkingRow.tsx'
import {
  blockedOnScreen,
  type Ctx,
  HINTS,
  hintUsed,
  mayShow,
  showed,
  sideChatExists,
  useHintsBlocked,
} from './hints.ts'

const SHOWN_MS = 20_000
const WAIT_MS = 1_500
const NONE: never[] = []

type On = { id: string; words: string; at: string; side: 'top' | 'bottom'; end?: true }

export function Hints({ threadId, phone }: { threadId: string; phone: boolean }) {
  const messages = useTalos((s) => ownValue(s.messages, threadId)) ?? NONE
  const thread = useTalos((s) => s.threads.find((t) => t.id === threadId))
  const hasSide = useTalos((s) => sideChatExists(s.threads))
  const working = useThreadState(threadId) === 'working'
  const canSideChat = useCanStartSideChat(thread)
  const draw = useComposerStore((s) => !!ownValue(s.chips, threadId)?.some((c) => c.file && canDrawOn(c.file)))
  const blocked = useHintsBlocked()
  const ctx: Ctx = { messages, working, phone, canSideChat, hasSide, draw }
  const live = useRef(ctx)
  live.current = ctx
  const [on, setOn] = useState<On | null>(null)
  const close = useCallback(() => setOn(null), [])
  // a side chat that drops after a quiet day still means this person knows the feature
  useEffect(() => {
    if (hasSide) hintUsed('sidechat')
  }, [hasSide])
  const due = blocked || on ? undefined : HINTS.find((h) => mayShow(h.id) && h.at(ctx))
  const dueId = due?.id
  useEffect(() => {
    if (!dueId) return
    // after a pause, and only if still due: the config has arrived and nothing else is open. Nothing is saved here: the
    // bubble does that once it stands (Bubble), so a target out of sight costs the person nothing.
    const t = setTimeout(() => {
      const h = HINTS.find((x) => x.id === dueId)
      const at = h?.at(live.current)
      if (h && at && mayShow(h.id) && !blockedOnScreen())
        setOn({ id: h.id, words: h.words(live.current), at, side: h.side, end: h.end })
    }, WAIT_MS)
    return () => clearTimeout(t)
  }, [dueId])
  if (!on || blocked) return null // a card that came, or the Mac going away, ends the search for a place too
  return createPortal(<Bubble on={on} ctx={live} onClose={close} />, document.body)
}

const INTERACTIVE = 'button, a, input, textarea, select, [contenteditable], [role=button]'

/** Where the bubble goes, or null: the pointer's spot must hit the target, and the bubble must fit and cover no control. */
function locate(el: HTMLElement, on: On) {
  const target = document.querySelector(on.at)
  const to = target?.getBoundingClientRect()
  if (!target || !to || !to.width) return null
  const point = on.end ? to.right - 60 : to.left + to.width / 2
  const w = el.offsetWidth
  const h = el.offsetHeight
  const left = Math.max(8, Math.min(on.end ? to.right - w : point - w / 2, innerWidth - 8 - w))
  // the side it asks for first, then the other
  for (const bottom of on.side === 'bottom' ? [true, false] : [false, true]) {
    const top = bottom ? to.bottom + 7 : to.top - 7 - h
    const spot = document.elementFromPoint(point, bottom ? to.bottom - 2 : to.top + 2)
    if (top < 8 || top + h > innerHeight - 8 || !spot || !target.contains(spot)) continue
    const covers = [
      [left + 6, top + 6],
      [left + 6, top + h - 6],
      [left + 24, top + h / 2],
    ].some(([x, y]) => document.elementFromPoint(x as number, y as number)?.closest(INTERACTIVE))
    if (!covers) return { left, top, arrow: Math.max(12, Math.min(point - left - 5, w - 22)), bottom }
  }
  return null
}

function Bubble({ on, ctx, onClose }: { on: On; ctx: { current: Ctx }; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const arrow = useRef<HTMLSpanElement>(null)
  const [seen, setSeen] = useState(false)
  // "Got it" goes with the bubble: a keyboard that stood on it goes on in the message box
  const leave = useCallback(() => {
    if (box.current?.contains(document.activeElement)) focusBox()
    onClose()
  }, [onClose])
  useEffect(() => {
    let stands = false // it counts as shown only once it has been placed where it can be seen
    let stop: ReturnType<typeof setTimeout> | undefined
    let frame = 0
    let last = 0
    const used = (e: Event) => (e as CustomEvent).detail === on.id && onClose()
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !stands || e.isComposing || e.keyCode === 229) return // input-method keys are not ours
      e.stopPropagation() // the message box must not take this Escape as Stop
      leave()
    }
    addEventListener('talos-hint-used', used)
    addEventListener('keydown', key, true)
    const place = (now: number) => {
      frame = requestAnimationFrame(place)
      if (!stands && now - last < 400) return // still looking: not every frame
      last = now
      const el = box.current
      const h = HINTS.find((x) => x.id === on.id)
      if (!el || !h?.at(ctx.current) || blockedOnScreen() || (!stands && !mayShow(on.id))) return onClose()
      const at = locate(el, on)
      if (!at) return stands ? onClose() : undefined
      el.style.left = `${at.left}px`
      el.style.top = `${at.top}px`
      if (arrow.current) {
        arrow.current.style.left = `${at.arrow}px`
        arrow.current.dataset.side = at.bottom ? 'bottom' : 'top'
      }
      if (!stands) {
        stands = true
        showed(on.id)
        setSeen(true)
        announce(on.words, 'hint') // a region that turns visible is not read by every screen reader
        stop = setTimeout(onClose, SHOWN_MS)
      }
    }
    frame = requestAnimationFrame(place)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(stop)
      removeEventListener('talos-hint-used', used)
      removeEventListener('keydown', key, true)
    }
  }, [on, ctx, onClose, leave])
  return (
    <div
      ref={box}
      data-testid="hint"
      className={`pointer-events-none fixed z-40 flex w-max max-w-[min(30rem,calc(100vw-1rem))] items-center gap-2 rounded-card border border-line bg-surface py-1 pr-2 pl-3 text-sm text-text transition-opacity duration-200 motion-reduce:transition-none ${seen ? 'opacity-100' : 'invisible opacity-0'}`}
    >
      <span
        ref={arrow}
        aria-hidden="true"
        className="absolute size-2.5 rotate-45 border-line bg-surface data-[side=bottom]:-top-[6px] data-[side=bottom]:border-t data-[side=bottom]:border-l data-[side=top]:-bottom-[6px] data-[side=top]:border-r data-[side=top]:border-b"
      />
      <p className="m-0 flex-1">{on.words}</p>
      <Button
        variant="ghost"
        className="pointer-events-auto"
        onMouseDown={(e) => e.preventDefault()} // a click or a tap leaves the focus where it is
        onClick={leave}
      >
        Got it
      </Button>
    </div>
  )
}
