// Starred models in the session model picker. Per device (localStorage), by the exact value the picker sends. Starring
// only reorders the menu; it never sends a command, so the running model is left alone. A star on a model the Mac no
// longer offers stays stored but is not shown, and comes back if the model is offered again.
import { useSyncExternalStore } from 'react'

export const FAVORITE_MODELS_KEY = 'talos-favorite-models'

const subs = new Set<() => void>()
function read(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(FAVORITE_MODELS_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}
let favs: string[] = typeof window === 'undefined' ? [] : read()

function set(next: string[]) {
  favs = next
  try {
    if (next.length) localStorage.setItem(FAVORITE_MODELS_KEY, JSON.stringify(next))
    else localStorage.removeItem(FAVORITE_MODELS_KEY)
  } catch {}
  for (const s of subs) s()
}

export function toggleFavoriteModel(value: string) {
  set(favs.includes(value) ? favs.filter((x) => x !== value) : [...favs, value])
}

/** Allowed models, starred ones first; both groups keep the allowed list's order. Only allowed values are returned. */
export function favoritesFirst(allowed: readonly string[], favorites: readonly string[]): string[] {
  return [...allowed.filter((m) => favorites.includes(m)), ...allowed.filter((m) => !favorites.includes(m))]
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== FAVORITE_MODELS_KEY && e.key !== null) return
    favs = read()
    for (const s of subs) s()
  })
}

export function useFavoriteModels(): string[] {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    () => favs,
    () => favs,
  )
}
