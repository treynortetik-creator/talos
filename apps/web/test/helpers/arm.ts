// An answer button does nothing for ARM_MS after it appears or moves (src/lib/pressArm.ts). A test that answers a card it has
// only just drawn moves the clock the rule reads past that wait. Only the clock moves: the rule itself stays on.
import { act, fireEvent } from '@testing-library/react'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'

export function passArmWait(): void {
  const before = armClock.now
  armClock.now = () => before() + ARM_MS
}

/** `user.click(armed(button))`: the button is found first, then the clock passes its wait. */
export function armed<T>(el: T): T {
  passArmWait()
  return el
}

/** What Enter and Space do on `el` in sight, and then 5,000 px down the page: true where the browser goes on to click it. */
export function keysTaken(el: Element): { inSight: boolean[]; outOfSight: boolean[] } {
  const own = el.getBoundingClientRect
  const at = (top: number) => {
    el.getBoundingClientRect = () =>
      ({ top, bottom: top + 44, left: 10, right: 110, width: 100, height: 44 }) as DOMRect
    act(() => void window.dispatchEvent(new Event('resize')))
    passArmWait()
    return ['Enter', ' '].map((key) => fireEvent.keyDown(el, { key }))
  }
  const taken = { inSight: at(100), outOfSight: at(5000) }
  el.getBoundingClientRect = own
  return taken
}
export const ONLY_IN_SIGHT = { inSight: [true, true], outOfSight: [false, false] }
