// This device's own preferences: the localStorage settings that are never sent anywhere. One list says what each is called,
// and what "unchanged" looks like, so Settings can show which ones differ and put them all back.
// The colour theme from the owner's config (talos-stock-theme) is not here: it follows the config, not this device.
import { GREEK_TILES } from '@talos-app/protocol'
import { SPEEDS } from '../features/threads/speed.ts'
import { CHAT_WIDTHS } from './chatWidth.ts'
import { isSendShortcutChange, SEND_SHORTCUT_KEY } from './sendShortcut.ts'
import { CODE_FONTS, CODE_SIZES, DEFAULT_CODE_SIZE, repaintFromStorage } from './theme.ts'

export type DevicePref = {
  key: string
  /** What the owner would call it. */
  label: string
  /** True when the stored text is the same as having nothing stored. Everything else counts as changed. */
  isDefault?: (raw: string) => boolean
}

const emptyJson = (raw: string) => {
  try {
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v) ? v.length === 0 : typeof v === 'object' && v !== null && Object.keys(v).length === 0
  } catch {
    return false
  }
}

/** No thread is on the Raw feed: every one opens on Chat, picked or not. */
const allChat = (raw: string) => {
  try {
    const v: unknown = JSON.parse(raw)
    return typeof v !== 'object' || v === null || !Object.values(v).includes('raw')
  } catch {
    return true
  }
}

const BIGGER_TEXT: readonly string[] = ['large', 'larger', 'largest']

export const DEVICE_PREFS: readonly DevicePref[] = [
  { key: 'talos-theme', label: 'Light or dark', isDefault: (r) => r !== 'light' && r !== 'dark' },
  { key: 'talos-text-size', label: 'Text size', isDefault: (r) => !BIGGER_TEXT.includes(r) },
  {
    key: 'talos-code-font',
    label: 'Code font',
    isDefault: (r) => !CODE_FONTS.some((f) => f.id === r && r !== 'default'),
  },
  {
    key: 'talos-code-size',
    label: 'Code size',
    isDefault: (r) => !(CODE_SIZES as readonly number[]).includes(Number(r)) || Number(r) === DEFAULT_CODE_SIZE,
  },
  {
    key: 'talos-chat-width',
    label: 'Chat width',
    isDefault: (r) => !CHAT_WIDTHS.some((w) => w.id === r && r !== 'comfortable'),
  },
  { key: 'talos-look', label: 'Thread switch look', isDefault: (r) => r !== 'plain' },
  {
    key: 'talos-icon-tile',
    label: 'Icon tiles',
    isDefault: (r) => r === 'terracotta' || !(GREEK_TILES as readonly string[]).includes(r),
  },
  { key: 'talos-seasonal-looks', label: 'Seasonal looks', isDefault: (r) => r !== 'off' },
  { key: 'talos-sidebar-collapsed', label: 'Slim sidebar', isDefault: (r) => r !== '1' },
  { key: 'talos-session-dock', label: 'Session panel docked', isDefault: (r) => r !== '1' },
  { key: 'talos-original-photos', label: 'Photos at original size', isDefault: (r) => r !== 'on' },
  { key: 'talos-chat-sounds', label: 'Chat sounds', isDefault: (r) => r !== 'on' },
  { key: 'talos.audio.speed', label: 'Audio speed', isDefault: (r) => !SPEEDS.some((x) => x === Number(r) && x !== 1) },
  { key: SEND_SHORTCUT_KEY, label: 'Send messages with', isDefault: (r) => !isSendShortcutChange(r) },
  { key: 'talos.curtainView', label: 'Chat or Raw feed', isDefault: allChat },
  { key: 'talos.drive.phone_voice', label: 'Phone’s voice as a fallback', isDefault: (r) => r !== '0' },
  { key: 'talos.keymap.v1', label: 'Keyboard shortcuts', isDefault: emptyJson },
]

const KEYS = new Set(DEVICE_PREFS.map((p) => p.key))
const watchers = new Set<() => void>()
let unwatch: (() => void) | undefined

/** While anyone listens, a write to one of these keys in this tab (any control, any module) is announced to them. */
function watchStorage(): () => void {
  const proto = Storage.prototype
  const { setItem, removeItem, clear } = proto
  const ping = (self: Storage, key: string | null) => {
    try {
      if (self !== localStorage || (key !== null && !KEYS.has(key))) return
    } catch {
      return
    }
    for (const w of [...watchers]) w()
  }
  proto.setItem = function (this: Storage, k: string, v: string) {
    setItem.call(this, k, v)
    ping(this, k)
  }
  proto.removeItem = function (this: Storage, k: string) {
    removeItem.call(this, k)
    ping(this, k)
  }
  proto.clear = function (this: Storage) {
    clear.call(this)
    ping(this, null)
  }
  return () => {
    proto.setItem = setItem
    proto.removeItem = removeItem
    proto.clear = clear
  }
}

/** Calls `cb` when a device preference is written in this tab. Returns the way to stop. No timer, no polling. */
export function subscribeDevicePrefs(cb: () => void): () => void {
  watchers.add(cb)
  unwatch ??= watchStorage()
  return () => {
    watchers.delete(cb)
    if (watchers.size === 0) {
      unwatch?.()
      unwatch = undefined
    }
  }
}

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/** The preferences that are not at their default on this device, in the list's order. */
export function changedDevicePrefs(): DevicePref[] {
  return DEVICE_PREFS.filter((p) => {
    const raw = read(p.key)
    return raw !== null && !p.isDefault?.(raw)
  })
}

/**
 * Takes every device preference back to its default. Each key is removed, then readers are told as another tab's change
 * would tell them (a `storage` event per key, `keymap:changed` for the shortcuts), and the root is repainted.
 */
export function restoreDevicePrefs() {
  for (const p of DEVICE_PREFS) {
    try {
      localStorage.removeItem(p.key)
    } catch {}
  }
  repaintFromStorage()
  for (const p of DEVICE_PREFS) window.dispatchEvent(new StorageEvent('storage', { key: p.key }))
  window.dispatchEvent(new Event('keymap:changed'))
}
