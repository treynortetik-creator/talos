// What a phone in a type or shell view needs of its screen: the whole height for the terminal, the screen sitting on the keyboard,
// the cursor line kept in view, and a tap on the terminal raising the keyboard.
import { type RefObject, useEffect } from 'react'
import { useFreeArea } from './viewport.ts'
import type { MountedTerminal } from './xtermMount.ts'

export function usePhoneScreen({
  phoneType,
  keyboard,
  boxRef,
  phoneInput,
  mounted,
}: {
  phoneType: boolean
  /** The hidden input has focus. */
  keyboard: boolean
  boxRef: RefObject<HTMLElement | null>
  phoneInput: RefObject<HTMLInputElement | null>
  mounted: RefObject<MountedTerminal | null>
}) {
  const kb = keyboard && phoneType
  // the whole height goes to the terminal: the bottom tab bar steps aside (src/theme/app.css)
  useEffect(() => {
    if (!phoneType) return
    const root = document.documentElement
    root.dataset.termFull = 'open'
    return () => {
      delete root.dataset.termFull
    }
  }, [phoneType])
  // the screen sits on the keyboard: it follows the part of the page the keyboard leaves free
  const free = useFreeArea(kb)
  // the cursor line stays in view while the keyboard is up (and whenever the box changes under it)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the refs are stable
  useEffect(() => {
    const box = boxRef.current
    if (!kb || !box) return
    const down = () => {
      const m = mounted.current
      if (m) m.revealCursor(box)
      else box.scrollTop = box.scrollHeight
    }
    down()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(down)
    ro.observe(box)
    return () => ro.disconnect()
  }, [kb])
  const raiseKeyboard = () => phoneInput.current?.focus()
  // A tap on the terminal (no move: a swipe makes no mouse events, and scrolls) raises the keyboard. The terminal's own mousedown is
  // stopped first: xterm would focus its helper textarea there (and the page blur it again), which takes the focus from our input, and
  // WebKit sends no click when xterm redraws the row under the finger. So the tap is read at mouseup, and click is a second chance.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the refs are stable
  useEffect(() => {
    const box = boxRef.current
    if (!phoneType || !box) return
    const stop = (e: MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
    }
    const raise = (e: MouseEvent) => {
      if (e.button === 0) phoneInput.current?.focus()
    }
    box.addEventListener('mousedown', stop, true)
    box.addEventListener('mouseup', raise)
    box.addEventListener('click', raise)
    return () => {
      box.removeEventListener('mousedown', stop, true)
      box.removeEventListener('mouseup', raise)
      box.removeEventListener('click', raise)
    }
  }, [phoneType])
  return { kb, free, raiseKeyboard }
}
