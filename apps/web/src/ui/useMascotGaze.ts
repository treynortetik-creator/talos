import { type RefObject, useEffect, useState } from 'react'
import { easeGaze, gazeAt, gazeFrame, neutral } from './mascotGaze.ts'

/**
 * The head follows a mouse or pen on the Mac and the web, and nothing else. There is no touch behavior (no look at a tap, none
 * toward the composer): the mascot is never on the phone. Until the first pointer move after mount the hook returns null, so the
 * mascot shows its own idle poster, and the first cell it can ever show is the straight-ahead one (cell 10), because the ease
 * starts from `neutral`. The Amphora hand-off from the 3D scene is matched to that frame.
 */
export function useMascotGaze(root: RefObject<HTMLElement | null>, enabled: boolean) {
  const [frame, setFrame] = useState<number | null>(null)
  useEffect(() => {
    if (!enabled) return
    let current = neutral
    let target = neutral
    let returning = false
    let previous = 0
    let raf = 0
    let timeout = 0

    function step(now: number) {
      current = easeGaze(current, target, now - previous)
      previous = now
      const moving = current.yaw !== target.yaw || current.pitch !== target.pitch
      setFrame(returning && !moving ? null : gazeFrame(current))
      raf = moving ? requestAnimationFrame(step) : 0
    }

    function animate() {
      if (raf) return
      previous = performance.now()
      raf = requestAnimationFrame(step)
    }

    function look(x: number, y: number) {
      const rect = root.current?.getBoundingClientRect()
      if (!rect?.width) return
      target = gazeAt(x - rect.left - rect.width / 2, y - rect.top - rect.height / 2, rect.width)
      returning = false
      animate()
      window.clearTimeout(timeout)
      timeout = window.setTimeout(() => {
        returning = true
        target = neutral
        animate()
      }, 3000)
    }
    const move = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') look(event.clientX, event.clientY)
    }
    window.addEventListener('pointermove', move, { passive: true })
    return () => {
      window.removeEventListener('pointermove', move)
      cancelAnimationFrame(raf)
      window.clearTimeout(timeout)
      setFrame(null)
    }
  }, [enabled, root])
  return enabled ? frame : null
}
