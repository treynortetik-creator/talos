// A temporary aid for the owner's own device: when the look debug flag is on, every thread switch leaves one line saying which
// path ran (the 3D jar, the short crossfade, or none) and why, with the numbers that decided it. The last line shows in a small
// corner badge, and the last few go with "Report a problem". A line holds only words from the lists below and whole numbers:
// never a thread name, an id or any message text.
//
// Turn it on:  open the app once with `?lookdebug=1` on the address (it is then kept on this device in localStorage), or set
// localStorage `talos-look-debug` to `1`. Turn it off with `?lookdebug=0`, or remove the key.
import { PROBLEM_LIMITS } from '@talos-app/protocol'

export const LOOK_DEBUG_KEY = 'talos-look-debug'
const URL_PARAM = 'lookdebug'
const KEEP = 20
const REPORT_LINES = 3

export type LookPath = '3d' | 'crossfade' | 'none'
/** Why a path ran: the 3D one says how the frames measured; the others say what sent the switch off it. */
export type LookWhy =
  | 'ok' // 3D, frames fine (or the switch ended before they were timed)
  | 'slow-strike' // 3D, but this switch's frames measured slow (one strike; two in a row end 3D for the session)
  | 'slow' // crossfade: two slow switches in a row
  | 'late' // crossfade: the jar's panels were not ready in time
  | 'not-ready' // crossfade: the kept stage was not built yet
  | 'gl-fail' // crossfade: no WebGL context could be made
  | 'chunk' // crossfade: the 3D chunk failed
  | 'gl-lost' // crossfade: the GL context was lost three times this session
  | 'reduce-motion' // crossfade: Reduce Motion is on
  | 'plain' // none: the look is Plain
  | 'quick' // none: another thread was chosen during the switch before
  | 'chunk-not-ready' // none: the 3D chunk had not arrived
  | 'first-load' // none: the page just opened
  | 'not-a-tap' // none: back, forward or a replace
  | 'not-thread' // none: the screen is not a thread
  | 'card-route' // none: a notification's card route
  | 'from-other' // none: left from a screen that is not Home, the list or a thread
  | 'same-thread' // none: the same thread again

export interface LookLine {
  path: LookPath
  why: LookWhy
  /** how long the kept stage took to build, ms */
  warmMs?: number
  /** how long this switch's panels took to be drawn on it, ms */
  prepMs?: number
  /** from the canvas being attached to the first frame, ms */
  firstMs?: number
  /** the median gap between the timed frames, ms */
  medianMs?: number
}

const num = (n: number | undefined) => (n === undefined || !Number.isFinite(n) || n < 0 ? '-' : String(Math.round(n)))

export function formatLine(l: LookLine): string {
  return `look path=${l.path} why=${l.why} warm=${num(l.warmMs)} prep=${num(l.prepMs)} first=${num(l.firstMs)} median=${num(l.medianMs)}`
}

export function lookDebugOn(): boolean {
  try {
    return localStorage.getItem(LOOK_DEBUG_KEY) === '1'
  } catch {
    return false
  }
}

/** `?lookdebug=1` keeps the flag on this device, `?lookdebug=0` takes it off. */
export function applyUrlFlag(search: string): void {
  const v = new URLSearchParams(search).get(URL_PARAM)
  try {
    if (v === '1') localStorage.setItem(LOOK_DEBUG_KEY, '1')
    else if (v === '0') localStorage.removeItem(LOOK_DEBUG_KEY)
  } catch {}
}

const lines: string[] = []
let badge: HTMLElement | null = null

export const recentLookLines = (): string[] => [...lines]
export function resetLookLines(): void {
  lines.length = 0
  badge?.remove()
  badge = null
  ;(globalThis as { __talosLookLines?: string[] }).__talosLookLines = lines
}

function show(text: string) {
  if (typeof document === 'undefined') return
  if (!badge || !badge.isConnected) {
    badge = document.createElement('div')
    badge.dataset.testid = 'look-debug-badge'
    badge.setAttribute('aria-hidden', 'true')
    badge.style.cssText =
      'position:fixed;left:4px;bottom:4px;z-index:70;pointer-events:none;max-width:calc(100vw - 8px);padding:2px 5px;' +
      'border-radius:4px;background:rgba(0,0,0,.72);color:#fff;font:10px/1.3 ui-monospace,Menlo,monospace;white-space:normal;word-break:break-word'
    document.body.append(badge)
  }
  badge.textContent = text
}

/** Records one switch's line. Does nothing unless the flag is on; never throws. */
export function recordLookLine(l: LookLine): void {
  try {
    if (!lookDebugOn()) return
    const text = formatLine(l)
    lines.push(text)
    while (lines.length > KEEP) lines.shift()
    ;(globalThis as { __talosLookLines?: string[] }).__talosLookLines = lines
    show(text)
  } catch {}
}

/**
 * The owner's note with the last few look lines after it (only when the flag was on). The note is never cut: if the lines do not fit
 * in what is left under the note's cap, fewer go, and none at all when the note leaves no room.
 */
export function withLookTrace(steps: string): string {
  for (let n = Math.min(REPORT_LINES, lines.length); n > 0; n--) {
    const trailer = `\n\nLook trace (words and numbers only):\n${lines.slice(-n).join('\n')}`
    if (steps.length + trailer.length <= PROBLEM_LIMITS.stepsChars) return steps + trailer
  }
  return steps
}
