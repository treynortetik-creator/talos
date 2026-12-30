// An answer button does nothing for ARM_MS after it appears or moves (src/lib/pressArm.ts). A test that answers a card it has
// only just drawn moves the clock the rule reads past that wait. Only the clock moves: the rule itself stays on.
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
