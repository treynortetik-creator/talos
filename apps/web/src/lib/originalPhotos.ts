// "Send photos at original size" (Settings > Appearance): off by default, kept on this device only.
import { useSyncExternalStore } from 'react'

const KEY = 'talos-original-photos'

export function originalPhotos(): boolean {
  try {
    return localStorage.getItem(KEY) === 'on'
  } catch {
    return false
  }
}

export function setOriginalPhotos(on: boolean) {
  try {
    if (on) localStorage.setItem(KEY, 'on')
    else localStorage.removeItem(KEY)
  } catch {}
  window.dispatchEvent(new Event(KEY))
}

function subscribe(update: () => void) {
  window.addEventListener(KEY, update)
  window.addEventListener('storage', update)
  return () => {
    window.removeEventListener(KEY, update)
    window.removeEventListener('storage', update)
  }
}
export const useOriginalPhotos = () => useSyncExternalStore(subscribe, originalPhotos, () => false)
