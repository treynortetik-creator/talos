// @vitest-environment node
import { createHash } from 'node:crypto'
import { appCsp } from '@talos-app/protocol'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

const ORIGIN = 'https://talos.example.com'
const map = '{"imports":{"/assets/app.js":"/assets/app-a1.js"}}'
const shell = `<script type="importmap">${map}</script><script>blocked()</script>`
const hash = createHash('sha256').update(map).digest('base64')
const policy = appCsp(ORIGIN).replace("script-src 'self'", `script-src 'self' 'sha256-${hash}'`)
type Listener = (e: unknown) => void
const listeners = new Map<string, Listener[]>()
const store = new Map<string, Response>()
// 'address' = what a response read back from the real cache reports; '' mimics a shell stored after a redirect.
let address: 'real' | 'empty' = 'real'
let offline = false

const key = (req: Request | string) => (typeof req === 'string' ? req : req.url)
const fakeCache = {
  put: async (req: Request | string, res: Response) => void store.set(key(req), res.clone()),
  match: async (req: Request | string) => {
    const out = store.get(key(req))?.clone()
    return out && address === 'real' ? Object.defineProperty(out, 'url', { value: key(req) }) : out
  },
  delete: async (req: Request | string) => store.delete(key(req)),
  keys: async () => Array.from(store.keys(), (url) => new Request(url)),
}

// workbox checks `instanceof FetchEvent`; a worker scope has the class, node does not.
class FakeExtendableEvent {}
class FakeFetchEvent extends FakeExtendableEvent {}

async function dispatch(type: string) {
  const waits: Promise<unknown>[] = []
  for (const fn of listeners.get(type) ?? [])
    fn(Object.assign(new FakeExtendableEvent(), { type, waitUntil: (p: Promise<unknown>) => waits.push(p) }))
  // waitUntil promises can add more (workbox queues its cache writes from inside); settle until none are new.
  for (let seen = 0; seen < waits.length; ) {
    seen = waits.length
    await Promise.all(waits)
  }
}

function requestFromWorker(path: string, mode: RequestMode = 'navigate'): Promise<Response> {
  let answer: Promise<Response> | undefined
  const request = new Request(new URL(path, ORIGIN))
  Object.defineProperty(request, 'mode', { value: mode })
  const respondWith = (p: Promise<Response>) => {
    answer ??= p
  }
  const event = Object.assign(new FakeFetchEvent(), { request, respondWith, waitUntil: () => {} })
  for (const fn of listeners.get('fetch') ?? []) if (!answer) fn(event)
  return answer ?? Promise.reject(new Error('the worker did not answer the request'))
}

afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('PROD', true)
  vi.spyOn(Response.prototype, 'blob').mockRejectedValue(new Error('WebKit can lose a Blob body: a blank page'))
  vi.stubGlobal('FetchEvent', FakeFetchEvent)
  vi.stubGlobal('ExtendableEvent', FakeExtendableEvent)
  vi.stubGlobal('caches', {
    open: async () => fakeCache,
    match: fakeCache.match,
    keys: async () => [],
    delete: async () => true,
  })
  vi.stubGlobal('fetch', async () => {
    if (offline) throw new TypeError('offline')
    return new Response(shell, {
      headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'" },
    })
  })
  Object.assign(globalThis, {
    self: globalThis,
    __WB_MANIFEST: [
      { url: 'index.html', revision: 'r1' },
      ...['app', 'a', 'b', 'c', 'd'].map((name) => ({ url: `assets/${name}.js`, revision: null })),
      { url: 'icons/greek/mascot-terracotta-28.png', revision: 'terracotta' },
      'icons/greek/mascot-cream-28.png',
    ],
    location: new URL(`${ORIGIN}/sw.js`),
    registration: { scope: `${ORIGIN}/` },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener: (t: string, fn: Listener) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
  })
  await import('../../src/sw.ts')
  await dispatch('install')
})

it('keeps the shell offline after a failed install', async () => {
  const current = [...store.keys()]
  store.set(`${ORIGIN}/assets/old.js`, new Response())
  await dispatch('activate')
  expect([...store.keys()]).toEqual(current)
  offline = true
  try {
    await dispatch('install')
    store.delete(`${ORIGIN}/assets/d.js`)
    await expect(dispatch('install')).rejects.toThrow()
    address = 'empty'
    for (const path of ['/', '/threads']) await checkShell(path)
  } finally {
    address = 'real'
    offline = false
  }
})

async function checkShell(path: string) {
  const res = await requestFromWorker(path)
  expect(res.headers.get('content-security-policy')).toBe(policy)
  expect(await res.text()).toBe(shell)
  expect(res.headers.get('content-type')).toBe('text/html')
  expect(res.status).toBe(200)
}
it('replaces stale CSP on cached navigations, and asks the network when the cached page cannot be read', async () => {
  await checkShell('/threads')
  vi.spyOn(Response.prototype, 'text').mockRejectedValueOnce(new Error('unreadable'))
  expect(await (await requestFromWorker('/threads')).text()).toBe(shell)
})
