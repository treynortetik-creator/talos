// Only typing waits. Enter starts the pending request once, and a filter change cancels it and starts its own.
import { type PointerEvent, useLayoutEffect, useRef } from 'react'

const TYPING_MS = 150
/** A press whose end never arrives (a right click, a scroll bar) holds the Mac's answer back no longer than this. */
const HOLD_MS = 1500

export function useSearchRequest(q: string) {
  const previous = useRef(q)
  const typing = previous.current !== q
  const pending = useRef<(() => void) | null>(null)
  useLayoutEffect(() => {
    previous.current = q
  }, [q])

  const schedule = (run: () => void) => {
    if (!typing) {
      run()
      return
    }
    const send = () => {
      clearTimeout(timer)
      pending.current = null
      run()
    }
    const timer = setTimeout(send, TYPING_MS)
    pending.current = send
    return () => {
      clearTimeout(timer)
      pending.current = null
    }
  }

  // A corrected snippet can change height, or the Mac may drop a row altogether. Let a tap finish
  // on the original list, including its click. Touch ends later than pointercancel during a swipe.
  const press = useRef<Promise<void> | null>(null)
  const release = useRef<(() => void) | null>(null)
  useLayoutEffect(() => () => release.current?.(), [])
  const hold = (e: PointerEvent) => {
    if (release.current) return
    const events = new AbortController()
    const captured = { capture: true, signal: events.signal }
    press.current = new Promise<void>((resolve) => {
      const end = () => {
        if (events.signal.aborted) return
        events.abort()
        setTimeout(() => {
          press.current = null
          release.current = null
          resolve()
        }, 0)
      }
      release.current = end
      setTimeout(end, HOLD_MS)
      // Losing window focus ends a press. The search box blurring when a row takes focus does not.
      window.addEventListener('blur', end, { signal: events.signal })
      window.addEventListener('pointerup', end, captured)
      if (e.pointerType === 'touch') {
        window.addEventListener('touchend', end, captured)
        window.addEventListener('touchcancel', end, captured)
      } else window.addEventListener('pointercancel', end, captured)
    })
  }
  return { schedule, submit: () => pending.current?.(), hold, press }
}
