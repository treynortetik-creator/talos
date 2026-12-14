// The service worker precaches every built file the app needs to start offline, minus a short deny-list of heavy lazy
// chunks. Starting needs more than what index.html links: the routes (home, thread list, welcome, inbox, approval cards,
// share target, settings) are React.lazy chunks that the entry script imports on first render. The deny-list files are
// cached by sw.ts the first time they are fetched (features/pwa/runtimeAssets.ts).

type Entry = { url: string; size: number; revision: string | null }

/** Heavy lazy chunks, matched by chunk name (the part before the content hash), so a new hash still matches. */
export const DENY_CHUNKS = ['engine', 'pdfDocument', 'xterm', 'temml'] as const

/** True when a built file (path relative to dist, with or without a leading slash) stays out of the precache. */
export function isDenied(url: string): boolean {
  const path = url.replace(/^\//, '')
  if (/\.bcmap$/.test(path)) return true
  if (path.startsWith('brand/mascot/')) return true
  const base = path.slice(path.lastIndexOf('/') + 1)
  return DENY_CHUNKS.some((name) => base.startsWith(`${name}-`))
}

/** A workbox manifestTransform: drop the deny-listed entries, keep everything else. */
export function precacheFilter() {
  return (entries: Entry[]) => ({ manifest: entries.filter((e) => !isDenied(e.url)), warnings: [] as string[] })
}
