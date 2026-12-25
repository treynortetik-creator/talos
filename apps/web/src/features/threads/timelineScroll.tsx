// The conversation's scroller, shared with the message box so Page Up/Down there scroll the thread (#1728). Home/End do
// so only when the caret already sits at the start/end of the text, so normal editing keys keep working.
import { createContext, type ReactNode, type RefObject, useContext } from 'react'

const Ctx = createContext<RefObject<HTMLElement | null> | null>(null)

export function TimelineScrollProvider({
  value,
  children,
}: {
  value: RefObject<HTMLElement | null>
  children: ReactNode
}) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export const useTimelineScroller = () => useContext(Ctx)

export type PageKey = 'PageUp' | 'PageDown' | 'Home' | 'End'

/** Which scroll the key asks for from a text box, or null when the box keeps the key. */
export function timelinePageKey(
  e: { key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean },
  box: { value: string; selectionStart: number; selectionEnd: number },
): PageKey | null {
  if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return null
  if (e.key === 'PageUp' || e.key === 'PageDown') return e.key
  const collapsed = box.selectionStart === box.selectionEnd
  if (e.key === 'Home' && collapsed && box.selectionStart === 0) return 'Home'
  if (e.key === 'End' && collapsed && box.selectionEnd === box.value.length) return 'End'
  return null
}

// Where the running smooth scroll is headed, per scroller. While an animation runs, scrollTop is only part-way, so a
// repeated key steps from this target instead; it is dropped when the scroll ends or the owner scrolls by hand.
const pending = new WeakMap<HTMLElement, { top: number; at: number }>()
const watched = new WeakSet<HTMLElement>()
// A browser that never sends 'scrollend' must not leave a stale target behind: past this age it is ignored. Held keys
// repeat far faster than this.
const PENDING_MAX_AGE_MS = 700
const HAND_EVENTS = ['wheel', 'touchstart', 'pointerdown'] as const

function watch(el: HTMLElement): void {
  if (watched.has(el)) return
  watched.add(el)
  const drop = () => pending.delete(el)
  el.addEventListener('scrollend', drop)
  for (const ev of HAND_EVENTS) el.addEventListener(ev, drop, { passive: true })
}

/** The thread was moved by `by` px under a smooth scroll, which stops for that: it goes on to where it was headed. */
export function carryOn(el: HTMLElement, by: number): void {
  const p = pending.get(el)
  if (!p || Date.now() - p.at > PENDING_MAX_AGE_MS) return
  p.top += by
  el.scrollTo({ top: p.top, behavior: 'smooth' })
}

/** Scrolls the conversation a page (smoothly; instantly with reduced motion). Quick repeats add up from the pending target. */
export function scrollTimeline(el: HTMLElement, key: PageKey): void {
  const max = Math.max(0, el.scrollHeight - el.clientHeight)
  const page = Math.round(el.clientHeight * 0.9)
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
  const now = Date.now()
  const p = pending.get(el)
  const live = !reduced && p !== undefined && now - p.at <= PENDING_MAX_AGE_MS && p.top !== el.scrollTop
  const from = live ? p.top : el.scrollTop
  const top =
    key === 'Home' ? 0 : key === 'End' ? max : Math.min(max, Math.max(0, from + (key === 'PageUp' ? -page : page)))
  if (reduced) {
    pending.delete(el)
  } else {
    watch(el)
    pending.set(el, { top, at: now })
  }
  el.scrollTo({ top, behavior: reduced ? 'auto' : 'smooth' })
}
