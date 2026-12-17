// Service worker registration and the notification-click bridge into the router.
import { setWorkerUpdater, watchServiceWorker } from '../../lib/appUpdate.ts'
import { startPendingSweep } from '../share/shareTarget.ts'

export async function registerServiceWorker(onNavigate: (url: string) => void): Promise<void> {
  if (typeof indexedDB !== 'undefined') startPendingSweep() // docs/V2-FEATURES.md V4.5: shared files live 24 h
  if (!('serviceWorker' in navigator)) return
  watchServiceWorker() // from page start: a hand-over before Shell (and UpdateReady) mounts must still count
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: string; url?: unknown } | null
    if (d?.type === 'talos:navigate' && typeof d.url === 'string' && d.url.startsWith('/') && !d.url.startsWith('//'))
      onNavigate(d.url)
  })
  try {
    const dev = import.meta.env.DEV
    const reg = await navigator.serviceWorker.register(dev ? '/dev-sw.js?dev-sw' : '/sw.js', {
      scope: '/',
      type: dev ? 'module' : 'classic',
    })
    // asked when the server says a newer build is out, and when a page kept open comes to the front (at most once a minute)
    // register() can resolve to nothing where workers are blocked (Playwright's serviceWorkers: 'block', some managed browsers)
    if (reg) setWorkerUpdater(() => void reg.update().catch(() => {}))
  } catch {
    // Unsupported (private mode, WebKit without a secure context): the app works without it.
  }
}
