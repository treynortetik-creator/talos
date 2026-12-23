// Letters typed while a tap during a switch is still under way (#1894). The switch takes the tap and only its release puts the caret
// in the message box (domLayer.ts), but the page is busy then, and a browser may hand it a key before the release, or before the
// press, of a click the owner made first: keys and the pointer wait in separate queues. Such a letter would reach the page with no
// box focused and be lost. It is kept here and typed into the text box the tap turns out to be on; a tap on anything else drops it.
import { isEditor, isTypedChar, typeInto } from './idle/firstKey.ts'

export type TextField = HTMLInputElement | HTMLTextAreaElement

/** A press whose release never comes is forgotten after this long. */
const PRESS_MS = 2000

export interface TapKeys {
  /** The switch's layer (or the growing view) took this pointerdown or mousedown. */
  press(e: Event): void
  /** That tap was released: focuses what `focus` finds and types what was kept into it. Call once the switch has ended. */
  release(focus: () => TextField | null): void
  /** The switch is over. With the button still down, the release is waited for here: the page's own press was taken away. */
  end(): void
}

export function watchTapKeys(doc: Document, focusAt: (e: Event) => TextField | null): TapKeys {
  let keys: KeyboardEvent[] = []
  /** when the press under way was made; null: none */
  let pressedAt: number | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const onKey = (e: KeyboardEvent) => {
    // a key that goes to a field is typed there by the browser
    if (isEditor(doc.activeElement)) return
    if (e.key === 'Backspace') keys.pop()
    else if (isTypedChar(e)) keys.push(e)
  }
  const off = () => {
    keys = []
    pressedAt = null
    clearTimeout(timer)
    doc.removeEventListener('keydown', onKey, { capture: true })
    doc.removeEventListener('pointerup', onUp, { capture: true })
    doc.removeEventListener('pointercancel', off, { capture: true })
    doc.removeEventListener('pointerdown', off, { capture: true })
  }
  const release: TapKeys['release'] = (focus) => {
    const from = pressedAt
    // by when each key was pressed, not when it was delivered: what was typed before the click was not meant for the box
    const typed = from === null ? [] : keys.filter((k) => !k.defaultPrevented && k.timeStamp >= from)
    off()
    const box = focus()
    if (box && typed.length > 0) typeInto(box, typed.map((k) => k.key).join(''))
  }
  const onUp = (e: Event) => release(() => focusAt(e))
  doc.addEventListener('keydown', onKey, { capture: true, passive: true })
  return {
    press(e) {
      // the mousedown follows the pointerdown of the same press; the earlier time of the two is the press
      pressedAt = e.type === 'mousedown' && pressedAt !== null ? Math.min(pressedAt, e.timeStamp) : e.timeStamp
    },
    release,
    end() {
      if (pressedAt === null) return off()
      doc.addEventListener('pointerup', onUp, { capture: true })
      doc.addEventListener('pointercancel', off, { capture: true })
      doc.addEventListener('pointerdown', off, { capture: true })
      timer = setTimeout(off, PRESS_MS)
    },
  }
}
