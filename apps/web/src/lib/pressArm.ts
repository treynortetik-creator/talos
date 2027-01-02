// A button that answers for the owner works once it has been in view, uncovered and still for ARM_MS; the owner's own scrolling
// does not count as moving. So a tap already on its way never lands on something the owner has not read. Nothing shows the wait
// and nothing is queued; a click it refuses says so (AnswerButton). The wait is a clock check made at the press, never a
// timer that a background tab may not run.
// Enter and Space count only while the owner can read the button, else its card comes into view (inSight.ts).
// HostChip uses the press rule; AnswerButton uses both halves; the thread uses the places to keep a waiting card still.

import { bringIntoSight, inSight } from './inSight.ts'

export const ARM_MS = 600
/** The clock the wait is measured on. Its own object, so that a test can move it without moving anything else's. */
export const armClock = {
  now: () => performance.now(),
  /**
   * How long ago the finger or key went down. A busy page gets to a press late, and by then the wait can be over for a card that
   * had only just moved when it was tapped. More than LAG_MAX_MS is two clocks that drifted apart (a computer that slept).
   */
  lag: (e: { timeStamp: number }): number => {
    const ms = performance.now() - e.timeStamp
    return ms > 0 && ms <= LAG_MAX_MS ? ms : 0
  },
}
const LAG_MAX_MS = 5000
/** How often the places are looked at without being told of a change. */
const LOOK_MS = 200
/** A button that moved by no more than this has not moved. */
const MOVE_PX = 8

/**
 * The press rule. `ready` says which wait was over `lag` ms ago, when the press was made: the time it started, or null while the
 * button was not armed. A pointer press counts only when that was the same, finished wait at pointerdown and at click; a keyboard or screen-reader click
 * (detail 0) when it is finished at click. `button`: the one whose keys have to be pressed in sight of it.
 */
export function pressRule(ready: (lag: number) => number | null, button?: () => HTMLElement | null) {
  let down: number | null = null
  return {
    down(e: { timeStamp: number }) {
      down = ready(armClock.lag(e))
    },
    accept(e: { detail: number; timeStamp: number }): boolean {
      const pressed = down
      down = null
      const now = ready(armClock.lag(e))
      return now !== null && (e.detail === 0 || pressed === now)
    },
    /**
     * Enter and Space on a button that is not armed, or out of sight, make no click at all, and neither does a key that is held down.
     * Only keys on the button itself: a screen reader and Switch Control click it, and Enter in a field of the card sends the form.
     */
    key(e: { key: string; repeat: boolean; timeStamp: number; preventDefault: () => void }) {
      if (e.key !== 'Enter' && e.key !== ' ') return
      const el = button?.()
      const hidden = el && !inSight(el)
      if (hidden || e.repeat || ready(armClock.lag(e)) === null) e.preventDefault()
      if (!hidden) return
      bringIntoSight(el)
      sweepPlaces(true)
    },
  }
}

type Place = {
  top: number
  bottom: number
  left: number
  /** How far every scrolling box around the button is scrolled, added up. */
  scroll: number
  /** How tall their content is, added up: a scroll that went back while it shrank was the browser's, not the owner's. */
  height: number
  /** The height of the visual viewport: it changes with the on-screen keyboard. */
  view: number
  drawn: boolean
  /** Something else (a sheet, a menu, a banner) lies over part of it, so a tap there was not meant for it. */
  covered: boolean
}

/**
 * `at`: the place its moves are measured from. `seen`: where it was at the last look, and `still`: since when it has been there.
 * `passed`: the owner went on past it with Jump, so the thread no longer keeps it in place.
 */
export type Placed = {
  el: HTMLElement
  since: number
  fresh: boolean
  passed: boolean
  at: Place
  seen: Place
  still: number
}

const placed = new Set<Placed>()

function placeOf(el: HTMLElement): Place {
  const r = el.getBoundingClientRect()
  const vv = window.visualViewport
  let scroll = 0 // not the visual viewport's own pan: Safari does that by itself when the keyboard opens
  let height = 0
  for (let p = el.parentElement; p; p = p.parentElement) {
    scroll += p.scrollTop
    height += p.scrollHeight
  }
  return {
    top: r.top - (vv?.offsetTop ?? 0),
    bottom: r.bottom - (vv?.offsetTop ?? 0),
    left: r.left,
    scroll,
    height,
    view: vv?.height ?? 0,
    drawn: r.height > 0,
    covered: coveredAt(el, r),
  }
}

/** Whether a tap on the button's middle or near one of its ends would land on something else. Off the screen nothing is hit. */
function coveredAt(el: HTMLElement, r: DOMRect): boolean {
  if (r.height === 0) return false
  // a disabled button lets the hit test through to what it stands in; a sheet over it is still a cover
  const own = el.matches(':disabled') ? (el.parentElement ?? el) : el
  // so does a card that stands still at first on the Hands-free screen (card-slot.tsx): the wait runs from when it can be seen
  const still = el.closest('.hf-card[inert]')
  const y = r.top + r.height / 2
  return [r.left + r.width / 2, r.left + 10, r.right - 10].some((x) => {
    const hit = document.elementFromPoint?.(x, y)
    return Boolean(hit && !own.contains(hit) && !(still && hit.contains(still)))
  })
}

/** When the height of the view last changed. */
let viewChanged = Number.NEGATIVE_INFINITY
/**
 * iOS changes the view for the keyboard and scrolls the thread itself 0 to 1 ms later (measured): a scroll this soon is not the owner's.
 * Short, because a scroll the owner makes right after the keyboard closed must not cost the next tap.
 */
const KEYBOARD_MS = 100

/** How far the button moved for a reason that is not the owner scrolling. `ours`: the app did any scrolling there was. */
function shiftOf(before: Place, now: Place, ours: boolean): number {
  const moved = now.top - before.top
  const clamped = now.scroll < before.scroll && now.height < before.height
  if (ours || clamped || now.view !== before.view) return moved
  const unexplained = moved + now.scroll - before.scroll
  return Math.abs(unexplained) < Math.abs(moved) ? unexplained : moved
}

/**
 * A button that has stayed in one place for ARM_MS is measured from there. Without this, the few pixels a card slides as it
 * appears would count for as long as it is on screen, and the next shift of half a pixel would make it wait again.
 */
function settle(unit: Placed) {
  if (armClock.now() - unit.still >= ARM_MS) unit.at = unit.seen
}

function look(unit: Placed, ours: boolean) {
  settle(unit)
  const before = unit.at
  const now = placeOf(unit.el)
  if (now.top !== unit.seen.top || now.left !== unit.seen.left) unit.still = armClock.now()
  unit.seen = now
  if (now.view !== before.view) viewChanged = armClock.now()
  const keyboard = armClock.now() - viewChanged < KEYBOARD_MS // only for the wait: the thread is never scrolled back for it
  unit.fresh = false
  if (
    Math.abs(shiftOf(before, now, ours || keyboard)) > MOVE_PX ||
    Math.abs(now.left - before.left) > MOVE_PX ||
    (now.drawn && !before.drawn) ||
    // what lay over it went away; scrolled out from under the header by the owner is not that (the app's own scroll, or the
    // keyboard going at the same time, says nothing about the owner)
    (before.covered && !now.covered && (ours || now.view !== before.view || now.scroll === before.scroll))
  ) {
    unit.since = armClock.now()
    unit.at = now
  } else if (now.scroll !== before.scroll || now.view !== before.view) unit.at = now
  // else the old place is kept, so that several small moves add up to one
  else unit.at = { ...before, height: now.height, drawn: now.drawn, covered: now.covered }
}

/** Look where every answer button is now; one that moved waits again. `ours`: called right after the app scrolled. */
export function sweepPlaces(ours = false): void {
  for (const unit of placed) look(unit, ours)
}

/**
 * How far to scroll `box` so that the topmost answer button the owner had in view in it is back where it was, or null when
 * there is none in view. A button that has only just appeared is not held: the thread still has to bring it into view.
 */
export function heldShift(box: HTMLElement): number | null {
  const view = box.getBoundingClientRect()
  let held: Placed | undefined
  for (const unit of placed) {
    settle(unit)
    const { fresh, passed, at } = unit
    if (fresh || passed || !at.drawn || at.top >= view.bottom || at.bottom <= view.top || !box.contains(unit.el))
      continue
    if (!held || at.top < held.at.top) held = unit
  }
  return held ? shiftOf(held.at, placeOf(held.el), false) : null
}

/** The owner tapped Jump: the answer buttons in `box` no longer hold the thread. A card that comes later does. */
export function passPlaces(box: HTMLElement): void {
  for (const unit of placed) if (box.contains(unit.el)) unit.passed = true
}

// Anything can move a button (a new row, a streaming reply, the keyboard, a banner, a sheet closing), so the places are
// looked at after every such change, once layout and the thread's own scrolling are done.
let frame = 0
let timer: ReturnType<typeof setTimeout> | undefined
const later = () => {
  if (frame || timer !== undefined) return
  frame = requestAnimationFrame(() => {
    frame = 0
    timer = setTimeout(() => {
      timer = undefined
      sweepPlaces()
    }, 0)
  })
}
const now = () => sweepPlaces()
/** Everything on screen has only just appeared to the owner, for a reason no place shows: every button waits again. */
export function restartWaits(): void {
  for (const unit of placed) unit.since = armClock.now()
}
/** Back from another app or the lock screen. */
const shown = () => {
  if (document.visibilityState === 'visible') restartWaits()
}

let unwatch: (() => void) | undefined
function watch(): () => void {
  const changes = new MutationObserver(later)
  changes.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true })
  const settled = ['load', 'transitionend', 'animationend'] as const
  for (const type of settled) document.addEventListener(type, later, true)
  document.addEventListener('scroll', now, true)
  document.addEventListener('visibilitychange', shown)
  window.addEventListener('resize', now)
  window.visualViewport?.addEventListener('resize', now)
  // Not every move is announced: the root element and the style sheets lie outside what is watched, and a page may stop drawing
  // frames while its timers still run. A move is dated when it is seen, so one first seen at a press would refuse that press.
  let asked = 0
  const clock = setInterval(() => {
    // the frame asked for a tick ago has still not come: look without it
    if (frame && frame === asked) sweepPlaces()
    else later()
    asked = frame
  }, LOOK_MS)
  return () => {
    clearInterval(clock)
    changes.disconnect()
    for (const type of settled) document.removeEventListener(type, later, true)
    document.removeEventListener('scroll', now, true)
    document.removeEventListener('visibilitychange', shown)
    window.removeEventListener('resize', now)
    window.visualViewport?.removeEventListener('resize', now)
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    frame = 0
    timer = undefined
  }
}

/** Start the wait for a button that has just appeared and keep watching its place. */
export function placeButton(el: HTMLElement): { unit: Placed; remove: () => void } {
  const at = placeOf(el)
  const now = armClock.now()
  const unit: Placed = { el, since: now, fresh: true, passed: false, at, seen: at, still: now }
  placed.add(unit)
  unwatch ??= watch()
  return {
    unit,
    remove: () => {
      placed.delete(unit)
      if (placed.size > 0) return
      unwatch?.()
      unwatch = undefined
      viewChanged = Number.NEGATIVE_INFINITY
    },
  }
}

/** The wait that was over for this button `lag` ms ago (the time it started), or null when it was not armed then. */
export function armedSince(unit: Placed, lag: number): number | null {
  look(unit, false)
  return armClock.now() - lag - unit.since >= ARM_MS ? unit.since : null
}
