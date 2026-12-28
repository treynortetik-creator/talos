// Whether somebody is at Talos right now, for what only moves to be looked at (the robot, the vase): it stands still while the window
// is not in front, and once nobody has touched anything for two minutes. The first touch, key or move of the mouse sets it going again.
// A window counts as in front until it says otherwise: right after its start the Mac app's page may not hold the focus yet.
import { useSyncExternalStore } from 'react'
import { watchOwnerInput } from '../features/look/idle/input.ts'

export const UNTOUCHED_MS = 2 * 60_000

let last = 0
let front = true
let used = true
let timer: ReturnType<typeof setTimeout> | undefined
let off: (() => void) | null = null
const listeners = new Set<() => void>()

/** Looks again, tells whoever listens about a change, and comes back when the two minutes could be over. */
function look() {
  clearTimeout(timer)
  timer = undefined
  const left = last + UNTOUCHED_MS - Date.now()
  const now = front && left > 0
  if (now) timer = setTimeout(look, left)
  if (now === used) return
  used = now
  for (const l of listeners) l()
}
function touched() {
  last = Date.now()
  front = true
  if (!used) look() // while in use the timer finds the new time when it fires
}
function away() {
  front = false
  look()
}

export function subscribeInUse(l: () => void): () => void {
  listeners.add(l)
  if (!off) {
    const input = watchOwnerInput(window, touched)
    window.addEventListener('focus', touched)
    window.addEventListener('blur', away)
    off = () => {
      input()
      window.removeEventListener('focus', touched)
      window.removeEventListener('blur', away)
      clearTimeout(timer)
    }
    last = Date.now()
    front = used = true
    look()
  }
  return () => {
    listeners.delete(l)
    if (listeners.size) return
    off?.()
    off = null
  }
}
const inUse = () => used
export const useInUse = (): boolean => useSyncExternalStore(subscribeInUse, inUse, inUse)
