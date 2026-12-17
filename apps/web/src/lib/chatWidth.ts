// Settings > Appearance > Chat width: how far the thread's reading column (messages, code, tables, the composer) may
// stretch on a wide screen. Per device (localStorage) like the text size. Comfortable is the 760 px column; the choice
// is one CSS variable on the root (--chat-w) that the thread column and the composer read. On a phone the screen is
// narrower than any of the three, so it has no effect there.
import { useSyncExternalStore } from 'react'

export type ChatWidth = 'comfortable' | 'wide' | 'full'
export const CHAT_WIDTH_KEY = 'talos-chat-width'
export const CHAT_WIDTHS: Array<{ id: ChatWidth; label: string; css: string | null }> = [
  { id: 'comfortable', label: 'Comfortable', css: null },
  { id: 'wide', label: 'Wide', css: '1100px' },
  { id: 'full', label: 'Full width', css: '100%' },
]

const subs = new Set<() => void>()

export function getChatWidth(): ChatWidth {
  try {
    const v = localStorage.getItem(CHAT_WIDTH_KEY)
    if (CHAT_WIDTHS.some((w) => w.id === v && v !== 'comfortable')) return v as ChatWidth
  } catch {}
  return 'comfortable'
}

/** Paints the stored width on the root. Called by applyTheme, so a reload and a change in another tab both reach it. */
export function applyChatWidth(width: ChatWidth = getChatWidth()) {
  const css = CHAT_WIDTHS.find((w) => w.id === width)?.css
  const root = document.documentElement
  if (css) root.style.setProperty('--chat-w', css)
  else root.style.removeProperty('--chat-w')
}

export function notifyChatWidth() {
  for (const s of subs) s()
}

export function setChatWidth(next: ChatWidth) {
  try {
    if (next === 'comfortable') localStorage.removeItem(CHAT_WIDTH_KEY)
    else localStorage.setItem(CHAT_WIDTH_KEY, next)
  } catch {}
  applyChatWidth(next)
  notifyChatWidth()
}

/** The quick toggle: comfortable, wide, full, then back. Returns the width now in force. */
export function cycleChatWidth(): ChatWidth {
  const i = CHAT_WIDTHS.findIndex((w) => w.id === getChatWidth())
  const next = (CHAT_WIDTHS[(i + 1) % CHAT_WIDTHS.length] as (typeof CHAT_WIDTHS)[number]).id
  setChatWidth(next)
  return next
}

export function useChatWidth(): ChatWidth {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    getChatWidth,
    () => 'comfortable',
  )
}

/** The thread header's right padding: clear of the usage chip in the corner, which a wider column no longer leaves room beside. */
export const headerEndPad = (w: ChatWidth) => (w === 'comfortable' ? 'pr-32 @min-[64rem]:pr-2' : 'pr-32')
