// What counts as the owner being there: a key, a paste, words that come into a text box without either (dictation), the pointer moving
// (really moving: a page that scrolls under a still mouse makes the browser send a move with the same place), a press or click, a touch,
// a turn of the wheel. NOT scroll events (streaming and auto-scroll make those), not mutations, not reading. The listeners are in the
// capture phase on the window, so no page handler can hide an event from them, and they are on only while the scene may play.

export const OWNER_EVENTS = [
  'keydown',
  'paste',
  'input',
  'pointerdown',
  'pointermove',
  'mousedown',
  'click',
  'touchstart',
  'touchmove',
  'wheel',
] as const

/** Listens for the owner. `onInput` gets every event that counts (a press or touch also says it is a first contact). */
export function watchOwnerInput(win: Window, onInput: (e: Event) => void): () => void {
  let x = Number.NaN
  let y = Number.NaN
  const on = (e: Event) => {
    if (e.type === 'pointermove') {
      const p = e as PointerEvent
      if (p.clientX === x && p.clientY === y) return
      x = p.clientX
      y = p.clientY
    }
    onInput(e)
  }
  // passive, except a key: the first typed key may need stopping (firstKey.ts), which a passive listener cannot do
  for (const t of OWNER_EVENTS) win.addEventListener(t, on, { capture: true, passive: t !== 'keydown' })
  return () => {
    for (const t of OWNER_EVENTS) win.removeEventListener(t, on, { capture: true })
  }
}

/** A press or touch that goes to the page: while the scene is up it only dismisses it and is not passed on (nothing seen was tapped). */
export const isPress = (e: Event): boolean =>
  e.type === 'pointerdown' || e.type === 'touchstart' || e.type === 'mousedown'
