/// <reference lib="webworker" />
// Service worker: precache the built app, show pushes from PushPayload, open in-scope URLs on click, set the badge.
import { appCsp, appPermissions } from '@talos-app/protocol'
import { addPlugins, addRoute, cleanupOutdatedCaches, matchPrecache } from 'workbox-precaching'
import { getOrCreatePrecacheController } from 'workbox-precaching/utils/getOrCreatePrecacheController.js'
import {
  notificationClickTarget,
  notificationForPush,
  pushBadgeToApply,
  viewingPushThread,
} from './features/pwa/pushLogic.ts'
import { goesToRelay } from './features/pwa/relayPaths.ts'
import { ASSET_CACHE, RUNTIME_ASSET_PATH } from './features/pwa/runtimeAssets.ts'
import { SHARE_TARGET_PATH } from './features/share/material.ts'
import { handleShareTarget, idbPendingStore } from './features/share/shareTarget.ts'

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<string | { url: string; revision: string | null }>
}

// The precached shell carries whatever CSP the relay sent when it was installed, so the worker sets the policy itself. The
// policy is compiled into sw.js: a relay policy change changes the worker and forces a reinstall. Production only: the vite
// dev server's react-refresh preamble is inline script, which this policy would block.
const stampPolicy = import.meta.env.PROD
const TILE_CACHE = 'talos-greek-tiles'
const TILE_PATH = /^\/icons\/greek\/[a-z]+-(?:terracotta|cream)-(?:28|56|96)\.png$/

// Rebuilt from the body rather than copied: a shell stored after a redirect has an empty address and is flagged redirected,
// which a copy keeps (and a navigation refuses) and which must never push the start offline. From text, never a Blob: WebKit
// reads a Blob body after the answer, and one its worker has already cleaned up leaves a blank page (WebKitBlobResource 1).
async function withPolicy(res: Response, path = '/'): Promise<Response> {
  if (!stampPolicy) return res
  const headers = new Headers(res.headers)
  const shell = await res.text()
  headers.set('Content-Security-Policy', appCsp(self.location.origin, shell, path))
  headers.set('Permissions-Policy', appPermissions(path))
  return new Response(shell, { status: res.status, statusText: res.statusText, headers })
}

// Workbox registers its own fetch listener before the one below, so it answers '/', '/index.html' and '/?utm_*' itself.
// Every HTML response it serves from the cache is stamped here, whichever listener asks.
addPlugins([
  {
    cachedResponseWillBeUsed: async ({ cachedResponse }) =>
      cachedResponse && (cachedResponse.headers.get('content-type') ?? '').includes('text/html')
        ? withPolicy(cachedResponse).catch(() => null) // unreadable: workbox asks the network instead
        : cachedResponse,
  },
])
// A device fetches tiles as it displays them. Installing the shell does not need either colour.
const precachedPaths = new Set<string>()
const precache = getOrCreatePrecacheController()
precache.addToCacheList(
  self.__WB_MANIFEST.filter((entry) => {
    const path = new URL(typeof entry === 'string' ? entry : entry.url, self.location.href).pathname
    precachedPaths.add(path)
    return !TILE_PATH.test(path)
  }),
)
addRoute()
// Share the route's controller: activation removes everything outside its list.
self.addEventListener('install', (event) => {
  const entries = precache.getURLsToCacheKeys().entries()
  async function download() {
    for (const [url, cacheKey] of entries) {
      const request = new Request(url, {
        cache: url === cacheKey ? 'default' : 'reload',
        credentials: 'same-origin',
        integrity: precache.getIntegrityForCacheKey(cacheKey),
      })
      await Promise.all(precache.strategy.handleAll({ event, request, params: { cacheKey } }))
    }
  }
  event.waitUntil(Promise.all(Array.from({ length: 4 }, download)).then(() => self.skipWaiting()))
})
self.addEventListener('activate', precache.activate)
cleanupOutdatedCaches()
// A new worker is a new release: hashed files of the old one are not wanted again, so the runtime cache starts empty.
self.addEventListener('activate', (e) => e.waitUntil(Promise.all([self.clients.claim(), caches.delete(ASSET_CACHE)])))

async function serveTile(req: Request): Promise<Response> {
  const cache = await caches.open(TILE_CACHE).catch(() => undefined)
  try {
    const response = await fetch(req)
    if (response.ok && response.headers.get('content-type') === 'image/png')
      await cache?.put(req, response.clone()).catch(() => {})
    return response
  } catch (error) {
    const cached = await cache?.match(req).catch(() => undefined)
    if (cached) return cached
    throw error
  }
}

// Not precached (the deny-list in vite.shell.ts): cache first, filled on first use.
async function serveAsset(req: Request): Promise<Response> {
  const cache = await caches.open(ASSET_CACHE).catch(() => undefined)
  const hit = await cache?.match(req).catch(() => undefined)
  if (hit) return hit
  const response = await fetch(req)
  if (response.ok && response.status === 200) await cache?.put(req, response.clone()).catch(() => {})
  return response
}

// SPA navigations are served the precached shell (offline start). API, media and the socket are never intercepted.
self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  // Share to Talos (Android and desktop Chrome): the manifest share_target POSTs here. Keep the material (files too) in
  // IndexedDB for 24 h and answer 303 /share?pending=<id>; the relay never sees the files.
  if (req.method === 'POST' && url.origin === self.location.origin && url.pathname === SHARE_TARGET_PATH) {
    event.respondWith(handleShareTarget(req, { store: idbPendingStore(), now: () => Date.now() }))
    return
  }
  if (req.method === 'GET' && url.origin === self.location.origin && !url.search && TILE_PATH.test(url.pathname)) {
    event.respondWith(serveTile(req))
    return
  }
  if (req.method === 'GET' && url.origin === self.location.origin && RUNTIME_ASSET_PATH.test(url.pathname)) {
    if (!req.headers.has('range') && !precachedPaths.has(url.pathname)) event.respondWith(serveAsset(req))
    return
  }
  if (req.mode !== 'navigate') return
  if (url.origin !== self.location.origin || goesToRelay(url.pathname)) return
  // Other SPA routes: the precached shell, stamped (the precache route above answers the shell's own addresses).
  event.respondWith(
    (async () => {
      try {
        const shell = (await matchPrecache('/index.html')) ?? (await matchPrecache('index.html'))
        if (shell) return await withPolicy(shell, url.pathname)
      } catch {} // unreadable: ask the network instead
      return fetch(req)
    })(),
  )
})

self.addEventListener('push', (event) => {
  let json: unknown = null
  try {
    json = event.data?.json()
  } catch {
    json = null
  }
  const n = notificationForPush(json)
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const seen = viewingPushThread(json, windows as unknown as WindowClient[], self.location.origin)
      await self.registration.showNotification(n.title, { ...n.options, ...(seen ? { silent: true } : {}) })
      // The owner is already looking at this thread: the reply is on screen, so the banner goes away at once.
      if (seen) for (const shown of await self.registration.getNotifications({ tag: n.options.tag })) shown.close()
      const badge = pushBadgeToApply(n.badge, seen)
      if (badge !== undefined) {
        const nav = self.navigator as Navigator & {
          setAppBadge?: (n?: number) => Promise<void>
          clearAppBadge?: () => Promise<void>
        }
        if (badge > 0) await nav.setAppBadge?.(badge).catch(() => {})
        else await nav.clearAppBadge?.().catch(() => {})
      }
    })(),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = notificationClickTarget(event.action, event.notification.data, self.location.origin)
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      // an app window only: a relay page (an org page, a media tab, a download) cannot route the message
      const existing = all.find((c) => {
        const u = new URL(c.url)
        return u.origin === self.location.origin && !goesToRelay(u.pathname)
      })
      if (existing) {
        // the thread first: focusing makes a hidden page visible, which may reload it (an update is ready), and the reload
        // must load the thread the notification was for
        existing.postMessage({ type: 'talos:navigate', url: target })
        await existing.focus()
        return
      }
      await self.clients.openWindow(target)
    })(),
  )
})
