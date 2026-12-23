// Ported from t3code apps/web/src/composer-logic.ts, commit e783df70, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// With packages/contracts/src/settings.ts.
// Settings > Keyboard shortcuts > Send messages with: which key sends from the message box. Per device (localStorage).
import { useSyncExternalStore } from 'react'

export type SendShortcut = 'enter' | 'mod-enter-multiline' | 'mod-enter'
export const SEND_SHORTCUT_KEY = 'talos-send-shortcut'

/** A stored choice other than the default; anything else reads as Enter. */
export const isSendShortcutChange = (raw: string | null): raw is Exclude<SendShortcut, 'enter'> =>
  raw === 'mod-enter-multiline' || raw === 'mod-enter'

const subs = new Set<() => void>()

export function getSendShortcut(): SendShortcut {
  try {
    const raw = localStorage.getItem(SEND_SHORTCUT_KEY)
    if (isSendShortcutChange(raw)) return raw
  } catch {}
  return 'enter'
}

export function setSendShortcut(next: SendShortcut) {
  try {
    if (next === 'enter') localStorage.removeItem(SEND_SHORTCUT_KEY)
    else localStorage.setItem(SEND_SHORTCUT_KEY, next)
  } catch {}
  for (const s of subs) s()
}

/** The choice now. Follows a change here, in another tab, and "Restore this device's defaults" (both a `storage` event). */
export function useSendShortcut(): SendShortcut {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      window.addEventListener('storage', cb)
      return () => {
        subs.delete(cb)
        window.removeEventListener('storage', cb)
      }
    },
    getSendShortcut,
    () => 'enter',
  )
}

/** True when Enter alone starts a new line in this text, and sending takes Command (or Ctrl) with it. */
export function composerRequiresModifier(sendShortcut: SendShortcut, prompt: string) {
  return sendShortcut === 'mod-enter' || (sendShortcut === 'mod-enter-multiline' && /[\r\n]/.test(prompt))
}
