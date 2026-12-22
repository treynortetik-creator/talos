// Whether the idle scene is covering a thread right now, for the one thing that must not run behind it: the read receipt. A
// thread the owner cannot see has not been read, so Timeline's `mark()` asks `isCovered(thread)` on every call, and a listener
// re-runs it once the thread has painted uncovered (a reply that came while the scene was up is read then, not before).
// Small and in the main bundle: Timeline imports it, the scene's own code sets it.

import { restartWaits } from '../../../lib/pressArm.ts'

let covered: string | null = null
const listeners = new Set<(thread: string) => void>()

/** True while the idle scene is up over this thread (set before the layer shows, cleared after it has gone). */
export const isCovered = (threadId: string): boolean => covered === threadId

/** The thread the scene covers now, or null. */
export const coveredThread = (): string | null => covered

/** Sets (a thread id) or clears (null) the covered thread. Clearing tells every listener which thread it was. */
export function setCovered(threadId: string | null): void {
  const was = covered
  covered = threadId
  // the layer lets taps through, so no button can tell that it was covered: the second tap of a double tap must not answer a card
  if (threadId === null) restartWaits()
  if (threadId === null && was !== null) for (const l of [...listeners]) l(was)
}

/**
 * `fn` runs once `threadId` has been painted uncovered: a frame after the cover went, and only if nothing has covered it again
 * since. Returns the cancel (a thread left behind drops its pending check: call it from the effect's cleanup).
 */
export function whenUncovered(threadId: string, fn: () => void): () => void {
  let raf: number | undefined
  let raf2: number | undefined
  const l = (was: string) => {
    if (was !== threadId) return
    if (raf !== undefined) cancelAnimationFrame(raf)
    if (raf2 !== undefined) cancelAnimationFrame(raf2)
    // two frames: the first lets the removal commit, the second is after it has painted
    raf = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (covered === null && !document.hidden) fn()
      })
    })
  }
  listeners.add(l)
  return () => {
    listeners.delete(l)
    if (raf !== undefined) cancelAnimationFrame(raf)
    if (raf2 !== undefined) cancelAnimationFrame(raf2)
  }
}
