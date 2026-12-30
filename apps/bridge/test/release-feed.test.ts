import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { desktopJsonPath } from '../src/app-managed.ts'
import { writeJsonAtomic } from '../src/fsutil.ts'
import { macStuckOn, macUpdateOnItsWay, noteMacAwake } from '../src/mac-update.ts'
import { FEED_STALE_MAX_MS, loadReleases, parseReleaseFeed } from '../src/release-feed.ts'
import { tempHome } from './helpers.ts'

const rel = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  ...extra,
})
const VERSIONS = ['0.1.6', '0.1.8', '0.1.10']
const loadReleaseList = async (d: Parameters<typeof loadReleases>[0]) => (await loadReleases(d)).versions
const FEED = [
  rel('mac-v0.1.8'),
  rel('mac-v0.1.6'),
  rel('mac-v0.1.10', { updated_at: '2026-11-20T10:00:00Z' }),
  rel('mac-v0.1.7', { draft: true }),
  rel('mac-v0.1.9', { prerelease: true }),
  rel('v0.2.0'), // not a mac tag
  rel('mac-v0.2'), // not strict semver
  rel('mac-v0.3.0-rc1'),
  rel('relay-v0.4.0'),
  rel('mac-v0.1.6'), // twice
  { tag_name: 5 },
  'junk',
]

test('mac-v<semver> only, no drafts or prereleases, sorted by semver (0.1.10 after 0.1.8), once each', () => {
  expect(parseReleaseFeed(FEED)).toEqual(VERSIONS)
})

type Seen = { url: string; headers: Headers }
function fakeFetch(answers: Array<() => Response | Promise<Response>>) {
  const seen: Seen[] = []
  const fn = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: new Headers(init?.headers) })
    const next = answers.shift()
    if (!next) throw new Error('unexpected fetch')
    return next()
  }
  return { fn, seen }
}
const ok =
  (body: unknown = FEED) =>
  () =>
    Response.json(body)
const boom = () => () => {
  throw new Error('offline')
}

test('uses the cache for 50 minutes, and knows when the newest release was updated', async () => {
  const clock = fakeClock()
  const f = fakeFetch([ok()])
  const d = { home: tempHome(), now: clock.now, fetch: f.fn }
  expect(await loadReleaseList(d)).toEqual(VERSIONS)
  clock.set(clock.now() + 50 * 60_000 - 1000)
  expect(await loadReleaseList(d)).toEqual(VERSIONS)
  expect((await loadReleases(d)).updated_at).toBe(Date.parse('2026-11-20T10:00:00Z'))
  expect(f.seen).toHaveLength(1)
  const g = fakeFetch([ok([rel('mac-v0.1.11')])])
  clock.set(clock.now() + 1000)
  expect(await loadReleaseList({ ...d, fetch: g.fn })).toEqual(['0.1.11'])
  expect(g.seen).toHaveLength(1)
})

test('a failed fetch keeps a cache up to 7 days old, then the answer is unknown', async () => {
  const home = tempHome()
  const clock = fakeClock()
  expect(await loadReleaseList({ home, now: clock.now, fetch: fakeFetch([ok()]).fn })).toHaveLength(3)
  clock.set(clock.now() + 3 * 86_400_000)
  expect(await loadReleaseList({ home, now: clock.now, fetch: fakeFetch([boom()]).fn })).toEqual(VERSIONS)
  clock.set(clock.now() + FEED_STALE_MAX_MS) // now 10 days since the fetch
  expect(await loadReleaseList({ home, now: clock.now, fetch: fakeFetch([boom()]).fn })).toBeUndefined()
})

test('a Mac that stays on an older version for a week is told apart from one that slept, moved on, updates now or follows other releases', async () => {
  const home = tempHome()
  const kv = new Map<string, string>()
  const store = { kvGet: (k: string) => kv.get(k), kvSet: kv.set.bind(kv), kvDelete: kv.delete.bind(kv) }
  let at = 0
  const look = (days: number, awake = 4, installed = '0.1.8', settings = {}) => {
    at += days * 86_400_000
    noteMacAwake(store, days * awake * 3600_000)
    writeJsonAtomic(join(home, 'release-feed.json'), { fetched_at: at, versions: VERSIONS })
    writeJsonAtomic(join(home, 'auto-update', 'phone-status.json'), { v: 1, at, installed, state: 'none' })
    writeJsonAtomic(desktopJsonPath(home), { auto_update: true, ...settings })
    return macStuckOn({ home, userHome: home, now: () => at, store })
  }
  expect([await look(1), await look(6), await look(1)]).toEqual([null, null, '0.1.8'])
  const way = (state: 'ready' | 'updating', hours: number) =>
    macUpdateOnItsWay({ installed: '0.1.8', state }, at + hours * 3600_000, store)
  expect([way('ready', 0), way('ready', 23), way('ready', 25), way('updating', 99)]).toEqual([true, true, false, true])
  expect([await look(1, 4, '0.1.10'), await look(1), await look(30, 0.4), await look(6)]).toEqual([
    null,
    null,
    null,
    '0.1.8',
  ])
  expect(await look(1, 4, '0.1.8', { auto_update: false })).toBeNull()
  expect(await look(1, 4, '0.1.8', { update_feed_url: 'https://example.com/' })).toBeNull()
})

describe('loadReleaseList: the request', () => {
  let srv: ReturnType<typeof Bun.serve> | undefined
  afterEach(() => srv?.stop(true))

  test('over a real socket: no Authorization header, and a redirect is not followed', async () => {
    const hits: Array<{ path: string; auth: string | null; ua: string | null }> = []
    srv = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        hits.push({ path: u.pathname, auth: req.headers.get('authorization'), ua: req.headers.get('user-agent') })
        if (u.pathname === '/redirect') return new Response(null, { status: 302, headers: { location: '/elsewhere' } })
        return Response.json(FEED)
      },
    })
    const base = `http://127.0.0.1:${srv.port}`
    expect(await loadReleaseList({ home: tempHome(), now: Date.now, url: `${base}/ok` })).toEqual(VERSIONS)
    expect(hits[0]?.auth).toBeNull()
    expect(hits[0]?.ua).toBe('talos-app-release-check')
    hits.length = 0
    expect(await loadReleaseList({ home: tempHome(), now: Date.now, url: `${base}/redirect` })).toBeUndefined()
    expect(hits.map((h) => h.path)).toEqual(['/redirect'])
  })

  test('a list of 3 MB is read as gzip, and one that unpacks past 8 MB is refused', async () => {
    let mb = 3
    srv = Bun.serve({
      port: 0,
      fetch(req) {
        const list = Buffer.from(JSON.stringify([...FEED, 'x'.repeat(mb * 1024 * 1024)]))
        const gzip = req.headers.get('accept-encoding') === 'gzip'
        return new Response(gzip ? Bun.gzipSync(list) : list, { headers: gzip ? { 'content-encoding': 'gzip' } : {} })
      },
    })
    const read = () => loadReleaseList({ home: tempHome(), now: Date.now, url: `http://127.0.0.1:${srv?.port}/` })
    expect(await read()).toEqual(VERSIONS)
    mb = 9
    expect(await read()).toBeUndefined()
  })

  test('the real guarded fetch refuses a name that resolves to a private address', async () => {
    const resolved: string[] = []
    const got = await loadReleaseList({
      home: tempHome(),
      now: Date.now,
      resolve: async (h) => {
        resolved.push(h)
        return ['10.0.0.5']
      },
    })
    expect(got).toBeUndefined()
    expect(resolved).toEqual(['api.github.com'])
  })
})
