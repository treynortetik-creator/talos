import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { runCli } from '../src/cli.ts'
import { releaseFeedTestSeam } from '../src/release-feed.ts'
import { tempHome } from './helpers.ts'

const rel = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  ...extra,
})
const FEED = [rel('mac-v0.1.6'), rel('mac-v0.1.7'), rel('mac-v0.1.8'), rel('mac-v0.1.9', { draft: true })]

let servers: Array<ReturnType<typeof Bun.serve>> = []
afterEach(() => {
  releaseFeedTestSeam.url = undefined
  releaseFeedTestSeam.timeoutMs = undefined
  for (const s of servers) s.stop(true)
  servers = []
})

/** A relay that answers /healthz with `health`, and a releases feed; counts the feed's requests. */
function world(health: Record<string, unknown>, feed: unknown = FEED) {
  const feedHits = { n: 0 }
  const feedSrv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      feedHits.n++
      return Response.json(feed)
    },
  })
  const relaySrv = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === '/healthz'
        ? Response.json({ ok: true, ...health })
        : new Response('no', { status: 404 }),
  })
  servers.push(feedSrv, relaySrv)
  const home = tempHome()
  releaseFeedTestSeam.url = `http://127.0.0.1:${feedSrv.port}/releases`
  // a loopback answer on a starved machine must not lose to the 10 s feed timer and read as "offline"
  releaseFeedTestSeam.timeoutMs = t(120_000)
  return {
    feedHits,
    home,
    env: {
      TALOS_APP_HOME: home,
      TALOS_APP_RELAY_URL: `http://127.0.0.1:${relaySrv.port}`,
    },
  }
}
const io = () => {
  const out: string[] = []
  return {
    out,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => out.push(l),
      prompt: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}
const doctorRow = async (env: Record<string, string>) => {
  const a = io()
  await runCli(['doctor', '--json', '--agent-dir', join(env.TALOS_APP_HOME as string, 'none')], a.io, env)
  const parsed = JSON.parse(a.out.join('\n')) as { checks: Array<{ name: string; level: string; detail: string }> }
  return parsed.checks
}
const statusJson = async (env: Record<string, string>) => {
  const a = io()
  await runCli(['status', '--json'], a.io, env)
  return JSON.parse(a.out.join('\n')) as { relay_release: Record<string, unknown> }
}

describe('doctor: relay release', () => {
  test('latest: ok, right after relay /healthz', async () => {
    const w = world({ version: 'abc1234', release: '0.1.8' })
    const rows = await doctorRow(w.env)
    const i = rows.findIndex((r) => r.name === 'relay /healthz')
    expect(rows[i + 1]).toMatchObject({ name: 'relay release', level: 'ok' })
    expect(JSON.stringify(rows[i + 1])).toContain('on 0.1.8 (the latest release)')
  })
  test('behind: warn with the count, both versions and the Railway way', async () => {
    const w = world({ version: 'abc1234', release: '0.1.6' })
    const row = (await doctorRow(w.env)).find((r) => r.name === 'relay release')
    expect(row?.level).toBe('warn')
    const text = JSON.stringify(row)
    expect(text).toContain('your online relay is 2 releases behind (on 0.1.6, latest 0.1.8)')
    expect(text).toContain('Railway updates an image relay within a few hours')
    expect(text).toContain('to update now, redeploy it in Railway')
  })
  test('a relay that says version: 7 does not crash doctor or status', async () => {
    const w = world({ version: 7, release: 8 })
    const row = (await doctorRow(w.env)).find((r) => r.name === 'relay release')
    expect(row?.level).toBe('ok')
    expect(JSON.stringify(row)).toContain('not a release build')
    expect((await statusJson(w.env)).relay_release).toEqual({ state: 'not-a-release' })
    const v = world({ version: 7, release: '0.1.8' })
    expect((await statusJson(v.env)).relay_release).toEqual({ state: 'latest', relay: '0.1.8', latest: '0.1.8' })
  })
})

describe('status: relay release', () => {
  test('--json: relay_release for latest, behind, not-a-release, unknown', async () => {
    expect((await statusJson(world({ version: 'abc1234', release: '0.1.8' }).env)).relay_release).toEqual({
      state: 'latest',
      relay: '0.1.8',
      latest: '0.1.8',
    })
    expect((await statusJson(world({ version: 'abc1234', release: '0.1.6' }).env)).relay_release).toEqual({
      state: 'behind',
      relay: '0.1.6',
      latest: '0.1.8',
      behind: 2,
    })
    expect((await statusJson(world({ version: 'abc1234' }).env)).relay_release).toEqual({ state: 'not-a-release' })
    const w = world({ version: 'abc1234', release: '0.1.8' })
    releaseFeedTestSeam.url = 'http://127.0.0.1:9/x'
    expect((await statusJson(w.env)).relay_release).toEqual({
      state: 'unknown',
      relay: '0.1.8',
    })
  })
})
