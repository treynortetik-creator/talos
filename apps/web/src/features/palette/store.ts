// Whether the palette (or the Cmd+J Needs-you list, or the New thread sheet it hosts) is open, and where focus goes back to.
import { create } from 'zustand'

export type PaletteMode = 'palette' | 'needs' | 'new'

// Pages inside the palette: "Change theme" opens a sub-list. Each level remembers the query typed before it opened, so
// Backspace on an empty box goes back and the earlier query comes back with it.
export type PalettePage = 'root' | 'theme' | 'textSize' | 'codeFont' | 'codeSize'
export type PaletteView = { page: PalettePage; parents: ReadonlyArray<{ page: PalettePage; query: string }> }
export const ROOT_VIEW: PaletteView = { page: 'root', parents: [] }

/** Open a page from the one on screen, keeping the query that was typed there. */
export function openPage(view: PaletteView, page: PalettePage, query: string): PaletteView {
  return { page, parents: [...view.parents, { page: view.page, query }] }
}

/** One level back, with the query that was typed before it opened. At the root there is nowhere to go. */
export function backPage(view: PaletteView): { view: PaletteView; query: string } {
  const parent = view.parents[view.parents.length - 1]
  if (!parent) return { view, query: '' }
  return { view: { page: parent.page, parents: view.parents.slice(0, -1) }, query: parent.query }
}

type State = {
  mode: PaletteMode | null
  /** What had focus when it opened (or the button that opened it): Esc puts focus back there. */
  returnTo: HTMLElement | null
  /** The address when it opened: a command that moved to another screen leaves focus there. */
  openedAt: string | null
  open: (mode: PaletteMode, from?: HTMLElement | null) => void
  /** Cmd+K again closes it. */
  toggle: (mode: PaletteMode) => void
  close: () => void
}

export function palettePathNow(): string {
  return typeof window === 'undefined' ? '' : window.location.pathname + window.location.search
}

/** Where focus goes when the palette closes: the opener, unless the route changed (the opened screen keeps focus) or the opener is gone or disabled. */
export function returnFocusTarget(): HTMLElement | null {
  const { returnTo, openedAt } = usePalette.getState()
  if (!returnTo?.isConnected) return null
  if (openedAt !== null && openedAt !== palettePathNow()) return null
  if ((returnTo as HTMLButtonElement).disabled || returnTo.getAttribute('aria-disabled') === 'true') return null
  return returnTo
}

export const usePalette = create<State>((set, get) => ({
  mode: null,
  returnTo: null,
  openedAt: null,
  open: (mode, from) => {
    const active = typeof document === 'undefined' ? null : document.activeElement
    const back = from ?? (active instanceof HTMLElement && active !== document.body ? active : null)
    const first = !get().mode
    set({ mode, returnTo: first ? back : get().returnTo, openedAt: first ? palettePathNow() : get().openedAt })
  },
  toggle: (mode) => (get().mode === mode ? get().close() : get().open(mode)),
  close: () => set({ mode: null }),
}))
