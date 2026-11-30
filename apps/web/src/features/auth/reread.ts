// When to read something again that did not come back: after a wait, or as soon as the app is in front. Nothing is read
// while the app is hidden (a phone in a pocket may be locked, and what failed once there fails again).
const inFront = () => document.visibilityState !== 'hidden'

/** Calls `fn` each time the app comes to the front. Returns the way to stop. */
export function onAppFront(fn: () => void): () => void {
  const check = () => {
    if (inFront()) fn()
  }
  document.addEventListener('visibilitychange', check)
  window.addEventListener('pageshow', check)
  return () => {
    document.removeEventListener('visibilitychange', check)
    window.removeEventListener('pageshow', check)
  }
}

/** Resolves after `ms` in front, or at once when the app comes back to the front. */
export function pauseBeforeReread(ms: number): Promise<void> {
  if (typeof document === 'undefined') return new Promise((r) => setTimeout(r, ms))
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const done = () => {
      if (timer) clearTimeout(timer)
      off()
      resolve()
    }
    const off = onAppFront(done)
    if (inFront()) timer = setTimeout(done, ms)
  })
}
