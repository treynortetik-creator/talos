// The one dispatcher: the keyboard (Shell) and the palette both run a keymap entry's `act` through here.
// Nothing here answers a card. Needs-you only OPENS /card/:id; the answer is that card's own buttons.

import { cycleChatWidth } from '../../lib/chatWidth.ts'
import type { ActionSpec } from '../../lib/keymap.ts'
import { noteOpen } from '../../lib/threadOpens.ts'
import { openFind } from '../find/openFind.ts'
import { openBell } from '../start/arrival.ts'
import { NEW_THREAD_PATH } from '../threads/newThread.ts'
import type { PaletteMode } from './store.ts'

export type ActionCtx = {
  nav: (to: string) => void
  /** Visible threads in sidebar order. */
  threads: ReadonlyArray<{ id: string }>
  currentThreadId: string | null
  topCardId: string | null
  /** False when the palette is not allowed here: the chord then goes back to the browser. */
  togglePalette: (mode: PaletteMode) => boolean
  /** Returns false when there is no Session panel to toggle here. */
  toggleSession: () => boolean
  toggleSidebar: () => void
  closeDetail: () => void
  /** Takes the picture of this screen and opens the bug reporter. */
  openBugReport: () => void
}

const open = (ctx: ActionCtx, path: string) => {
  noteOpen(path)
  ctx.nav(path)
}

/** True when it did something (false leaves the browser's own key alone). */
export function runAction(act: ActionSpec, ctx: ActionCtx): boolean {
  switch (act.kind) {
    case 'thread': {
      const t = ctx.threads[act.index]
      if (t) open(ctx, `/t/${t.id}`)
      return true
    }
    case 'threadStep': {
      const at = ctx.threads.findIndex((t) => t.id === ctx.currentThreadId)
      const to = at < 0 ? (act.by > 0 ? 0 : ctx.threads.length - 1) : at + act.by
      const t = ctx.threads[to]
      if (t) open(ctx, `/t/${t.id}`)
      return true
    }
    case 'nav':
      ctx.nav(act.to)
      return true
    case 'ui':
      switch (act.name) {
        case 'palette':
          return ctx.togglePalette('palette')
        case 'needs':
          openBell()
          return true
        case 'newThread':
          open(ctx, NEW_THREAD_PATH)
          return true
        case 'topCard':
          if (!ctx.topCardId) return false
          open(ctx, `/card/${ctx.topCardId}`)
          return true
        case 'findInThread':
          if (!ctx.currentThreadId) return false
          // in the open conversation itself; a screen of the thread with no chat on it goes to the search screen
          if (openFind(ctx.currentThreadId)) return true
          ctx.nav(`/search?thread=${encodeURIComponent(ctx.currentThreadId)}`)
          return true
        case 'sessionPanel':
          return ctx.toggleSession()
        case 'sidebar':
          ctx.toggleSidebar()
          return true
        case 'close':
          ctx.closeDetail()
          return true
        case 'chatWidth':
          cycleChatWidth()
          return true
        case 'bugReport':
          ctx.openBugReport()
          return true
      }
  }
}

/** Entries that open a box of their own. They stay out of an open dialog and of the approval sheet: a dialog owns the keyboard. */
export const DIALOG_GUARDED: ReadonlySet<string> = new Set([
  'palette',
  'needsYou',
  'findInThread',
  'shortcuts',
  'newThread',
  'reportBug',
])

/** An open box holds work that a route change would take off the screen (a drawing): it marks its dialog `data-holds-work`. */
export const dialogHoldsWork = (): boolean => document.querySelector('[data-holds-work][data-state="open"]') !== null

/** A dialog other than the palette's own is open, or the approval sheet owns the screen. */
export function dialogOpen(approving: boolean): boolean {
  return (
    approving ||
    document.querySelector(
      '[role="dialog"][data-state="open"]:not([data-palette]), [role="alertdialog"][data-state="open"]',
    ) !== null
  )
}
