// The second tap of a double tap, made on a sheet that the first one closed, lands on what was under the sheet: under Allow in an
// approval's Details that is the message box's Stop (or Send) button. So no press counts for a moment after such a sheet closed,
// as none counts on an answer button that has just appeared (pressArm.ts). Keys and screen readers (a click with detail 0) do.
import { ARM_MS, armClock } from './pressArm.ts'

const PRESS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'] as const

let end = () => {}
/** For tests: the guard outlives the sheet on purpose; a test starts without the last one's. */
export const endDropTaps = () => end()

/** Drops every press on the page from now for `ms`, and the rest of one that began in that time. */
export function dropTaps(ms = ARM_MS): void {
  end()
  const until = armClock.now() + ms
  let begun = false
  const drop = (e: MouseEvent) => {
    const late = armClock.now() - armClock.lag(e) >= until // when it was made, not when a busy page got to it
    if (e.type === 'pointerdown') begun = !late
    if (late && !begun) return off()
    if (e.type === 'click' && e.detail === 0) return
    e.stopImmediatePropagation()
    e.preventDefault()
    if (late && e.type === 'click') off()
  }
  const off = () => {
    for (const type of PRESS) window.removeEventListener(type, drop, true)
  }
  end = off
  for (const type of PRESS) window.addEventListener(type, drop, true)
}
