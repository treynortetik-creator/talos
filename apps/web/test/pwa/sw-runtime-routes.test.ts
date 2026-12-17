// @vitest-environment node
// How the worker routes requests that the precache does not answer: runtime cache for same-origin GETs of built assets,
// pass-through for everything else, and an activate step that deletes only the runtime asset cache.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const ORIGIN = 'https://talos.example.com'
type Listener = (e: unknown) => void
const listeners = new Map<string, Listener[]>()
const stores = new Map<string, Map<string, Response>>()
const deleted: string[] = []
let fetched: string[] = []

class FakeExtendableEvent {}
class FakeFetchEvent extends FakeExtendableEvent {}

const cacheOf = (name: string) => {
  const s = stores.get(name) ?? new Map<string, Response>()
  stores.set(name, s)
  return {
    put: async (req: Request | string, res: Response) =>
      void s.set(typeof req === 'string' ? req : req.url, res.clone()),
    match: async (req: Request | string) => s.get(typeof req === 'string' ? req : req.url)?.clone(),
    delete: async () => true,
    keys: async () => [],
  }
}

/** Dispatches a fetch; resolves to the response the worker gave, or null when it let the request pass through. */
async function ask(path: string, init: RequestInit = {}, mode: RequestMode = 'cors'): Promise<Response | null> {
  const request = new Request(new URL(path, ORIGIN), init)
  Object.defineProperty(request, 'mode', { value: mode })
  let answer: Promise<Response> | undefined
  for (const fn of listeners.get('fetch') ?? [])
    fn(
      Object.assign(new FakeFetchEvent(), {
        request,
        respondWith: (p: Promise<Response>) => {
          answer ??= p
        },
        waitUntil: () => {},
      }),
    )
  return answer ? answer : null
}

afterAll(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

beforeAll(async () => {
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('PROD', true)
  vi.stubGlobal('FetchEvent', FakeFetchEvent)
  vi.stubGlobal('ExtendableEvent', FakeExtendableEvent)
  vi.stubGlobal('caches', {
    open: async (name: string) => cacheOf(name),
    match: async () => undefined,
    has: async () => true,
    keys: async () => [
      'talos-runtime-assets',
      'talos-greek-tiles',
      'workbox-precache-v2-https://talos.example.com/',
      'other',
    ],
    delete: async (name: string) => {
      deleted.push(name)
      return true
    },
  })
  vi.stubGlobal('fetch', async (input: Request | string) => {
    const u = typeof input === 'string' ? input : input.url
    fetched.push(u)
    return new Response('body', { status: 200, headers: { 'content-type': 'text/javascript' } })
  })
  Object.assign(globalThis, {
    __WB_MANIFEST: [
      { url: 'index.html', revision: 'r1' },
      { url: 'assets/shell.js', revision: null },
    ],
    location: new URL(`${ORIGIN}/sw.js`),
    registration: { scope: `${ORIGIN}/` },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener: (t: string, fn: Listener) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
  })
  Object.assign(globalThis, { self: globalThis })
  await import('../../src/sw.ts')
})

describe('runtime asset routing', () => {
  it.each([
    '/assets/engine-X1.js',
    '/assets/pdf.worker.min-X1.mjs',
    '/assets/FoxitSerif-X1.pfb',
    '/brand/mascot/x.webm',
  ])('GET %s is fetched once, stored, then served from the cache', async (path) => {
    fetched = []
    const first = await ask(path)
    expect(first && (await first.text())).toBe('body')
    expect(fetched).toEqual([`${ORIGIN}${path}`])
    const second = await ask(path)
    expect(second && (await second.text())).toBe('body')
    expect(fetched).toHaveLength(1)
    expect(stores.get('talos-runtime-assets')?.has(`${ORIGIN}${path}`)).toBe(true)
  })
  it('passes through (no answer, nothing cached) for non-GET, cross-origin, Range and out-of-scope requests', async () => {
    fetched = []
    const before = stores.get('talos-runtime-assets')?.size ?? 0
    expect(await ask('/assets/new-A.js', { method: 'POST', body: 'x' })).toBeNull()
    expect(await ask('/assets/new-B.js', { headers: { range: 'bytes=0-9' } })).toBeNull()
    expect(await ask('https://cdn.example.com/assets/new-C.js')).toBeNull()
    expect(await ask('/api/threads')).toBeNull()
    expect(await ask('/media/x.png')).toBeNull()
    expect(fetched).toEqual([])
    expect(stores.get('talos-runtime-assets')?.size ?? 0).toBe(before)
  })
  it('does not put a precached path in the runtime cache (the precache route owns it)', async () => {
    await ask('/assets/shell.js')
    expect(stores.get('talos-runtime-assets')?.has(`${ORIGIN}/assets/shell.js`) ?? false).toBe(false)
  })
})

describe('activate', () => {
  it('deletes only the runtime asset cache', async () => {
    for (const fn of listeners.get('activate') ?? []) {
      const waits: Promise<unknown>[] = []
      fn(Object.assign(new FakeExtendableEvent(), { waitUntil: (p: Promise<unknown>) => waits.push(p) }))
      await Promise.all(waits)
    }
    expect(deleted).toEqual(['talos-runtime-assets'])
  })
})

describe('relay pages reached by a top-level navigation', () => {
  it.each([
    '/oauth/nyx?state=s_abcdefghijklmnopqrstuvwxyz012345&code=c1&iss=https%3A%2F%2Fnyx.example',
    '/.well-known/talos',
  ])('lets %s reach the relay instead of answering with the app shell', async (path) => {
    fetched = []
    expect(await ask(path, {}, 'navigate')).toBeNull()
  })
})
