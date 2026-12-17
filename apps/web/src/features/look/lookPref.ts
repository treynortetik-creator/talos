// Settings > Appearance > Look: whether a thread switch turns the jar (Amphora) or just changes the screen (Plain). Per
// device (localStorage), like the text size and the sidebar fold: it is never sent to the relay or the Mac. Amphora until
// the owner picks Plain; only Plain is stored.
import { useSyncExternalStore } from 'react'

export type Look = 'amphora' | 'plain'
export const LOOK_PREF_KEY = 'talos-look'

const subs = new Set<() => void>()
function read(): Look {
  try {
    return localStorage.getItem(LOOK_PREF_KEY) === 'plain' ? 'plain' : 'amphora'
  } catch {
    return 'amphora'
  }
}
let current: Look = typeof window === 'undefined' ? 'amphora' : read()

export function getLook(): Look {
  return current
}

if (typeof window !== 'undefined') {
  // another tab, or "Restore this device's defaults" in this one: read the stored value again
  window.addEventListener('storage', (e) => {
    if (e.key !== null && e.key !== LOOK_PREF_KEY) return
    const next = read()
    if (next === current) return
    current = next
    for (const s of subs) s()
  })
}

export function setLook(next: Look) {
  current = next
  try {
    if (next === 'plain') localStorage.setItem(LOOK_PREF_KEY, 'plain')
    else localStorage.removeItem(LOOK_PREF_KEY)
  } catch {}
  for (const s of subs) s()
}

if (typeof window !== 'undefined') {
  // another tab on this device changed it
  window.addEventListener('storage', (e) => {
    if (e.key !== LOOK_PREF_KEY && e.key !== null) return
    const next = read()
    if (next === current) return
    current = next
    for (const s of subs) s()
  })
}

export function useLook(): Look {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    () => current,
    () => 'amphora',
  )
}
