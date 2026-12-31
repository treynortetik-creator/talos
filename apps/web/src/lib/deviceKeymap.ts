import { useMemo, useSyncExternalStore } from 'react'
import { supportedChord } from './captureChord.ts'
import {
  type Chord,
  chordMatches,
  DEFAULT_KEYMAP,
  isMacPlatform,
  type Overrides,
  resolveKeymapChecked,
} from './keymap.ts'

const KEY = 'talos.keymap.v1'
const CHANGE = 'keymap:changed'

function snapshot() {
  try {
    return localStorage.getItem(KEY)
  } catch {
    return null
  }
}

function subscribe(refresh: () => void) {
  const storage = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) refresh()
  }
  window.addEventListener('storage', storage)
  window.addEventListener(CHANGE, refresh)
  return () => {
    window.removeEventListener('storage', storage)
    window.removeEventListener(CHANGE, refresh)
  }
}

function read(raw: string | null): Overrides {
  const overrides: Overrides = {}
  try {
    const value = JSON.parse(raw ?? '{}')
    for (const { id, scope } of DEFAULT_KEYMAP) {
      const chord = value?.[id]
      if (chord === null || supportedChord(chord, scope, isMacPlatform())) overrides[id] = chord
    }
  } catch {
    // Use the defaults when a preference cannot be read.
  }
  return overrides
}

export function useDeviceKeymap() {
  const raw = useSyncExternalStore(subscribe, snapshot, () => null)
  return useMemo(() => {
    const overrides = read(raw)
    return { overrides, ...resolveKeymapChecked(DEFAULT_KEYMAP, overrides) }
  }, [raw])
}

type RecordedKey = { event: KeyboardEvent; mac: boolean }

export function bindingConflict(overrides: Overrides, id: string, next: Chord | null, recorded?: RecordedKey) {
  const { keymap, conflicts } = resolveKeymapChecked(DEFAULT_KEYMAP, { ...overrides, [id]: next })
  const collision = conflicts.find((c) => c.ids.includes(id))
  return keymap.find((entry) => {
    if (entry.id === id || !entry.chord) return false
    return collision?.ids.includes(entry.id) || (recorded && chordMatches(recorded.event, entry.chord, recorded.mac))
  })?.label
}

/** Re-read on save so editing one command preserves the latest edits from other tabs. */
export function saveBinding(id: string, next: Chord | null, recorded?: RecordedKey): string | undefined {
  try {
    const overrides = read(localStorage.getItem(KEY))
    const conflict = bindingConflict(overrides, id, next, recorded)
    if (conflict) return `Already assigned to ${conflict}.`
    const shipped = DEFAULT_KEYMAP.find((e) => e.id === id)?.chord
    if (shipped?.code === next?.code && !!shipped?.shift === !!next?.shift) delete overrides[id]
    else overrides[id] = next
    if (Object.keys(overrides).length) localStorage.setItem(KEY, JSON.stringify(overrides))
    else localStorage.removeItem(KEY)
    window.dispatchEvent(new Event(CHANGE))
  } catch {
    return 'Couldn’t save shortcuts. Free up space on this device and try again.'
  }
}
