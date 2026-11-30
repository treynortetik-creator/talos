// Where the palette may open: decided by the POINTER only. A computer with a mouse or trackpad gets it, from the explicit Cmd/Ctrl+K
// (or +J) chord, at any window width (a narrow window uses the palette's full-window style). A phone in either orientation, and a
// touch screen with only a keyboard (an iPad or iPhone with a hardware keyboard), never does: no way to see or aim at it. Everything
// the palette lists is in the phone's menu and its bottom bar.
import { type PaletteMode, usePalette } from './store.ts'

/** True when a fine pointer is attached. No matchMedia (jsdom): a computer. */
export function paletteAllowed(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  return window.matchMedia('(any-pointer: fine)').matches
}

/** The one place a chord opens or closes the palette. Refused: nothing opens, an open one closes, and false sends the key back to the browser. */
export function togglePaletteHere(mode: PaletteMode): boolean {
  if (!paletteAllowed()) {
    if (usePalette.getState().mode) usePalette.getState().close()
    return false
  }
  usePalette.getState().toggle(mode)
  return true
}
