// `talos-app relay update`: one redeploy, then watch the relay's /healthz until it is on the new release.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  cli,
  connectProject,
  ENV_ID,
  FAKE_PROJECT_TOKEN,
  PROJECT_ID,
  RELAY_SERVICE_ID,
  useWorldCleanup,
  world,
} from './helpers.ts'

useWorldCleanup()

describe('relay update', () => {
  test('not connected: says how to connect, and the Railway way, and asks Railway nothing', async () => {
    const w = world()
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.all).toContain('talos-app relay connect')
    expect(r.all).toContain('Railway updates an image relay within a few hours; to update now, redeploy it in Railway')
    expect(w.railway.calls).toHaveLength(0)
  })
  test('a relay that deploys from main is refused: no request at all', async () => {
    const w = world({ relayRelease: undefined })
    await connectProject(w)
    w.railway.calls.length = 0
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain("your relay deploys from main; it isn't updated from releases")
    expect(w.railway.redeploys()).toHaveLength(0)
    expect(w.railway.calls).toHaveLength(0)
  })
  test('already on the latest release (or newer): says so, sends nothing', async () => {
    for (const release of ['0.1.8', '0.2.0']) {
      const w = world({ relayRelease: release })
      await connectProject(w)
      const r = await cli(w, ['relay', 'update'])
      expect(r.code, release).toBe(0)
      expect(r.out, release).toContain(release === '0.1.8' ? 'already on 0.1.8' : 'already on 0.2.0')
      expect(w.railway.redeploys(), release).toHaveLength(0)
    }
  })
  test('behind: exactly one mutation with the right ids and header, then it watches until the release moves', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    w.railway.onRedeploy = () => {
      w.relay.moveTo = '0.1.8'
      w.relay.after = 2
    }
    const r = await cli(w, ['relay', 'update'])
    expect(r.code, r.all).toBe(0)
    const sent = w.railway.redeploys()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.variables).toEqual({ serviceId: RELAY_SERVICE_ID, environmentId: ENV_ID })
    expect(sent[0]?.projectHeader).toBe(FAKE_PROJECT_TOKEN)
    expect(sent[0]?.authHeader).toBeUndefined()
    expect(r.out).toContain('redeploying')
    expect(r.out).toContain('relay is on 0.1.8')
    expect(r.sleeps.length).toBeGreaterThan(0)
    for (const ms of r.sleeps) expect(ms).toBe(10_000)
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
    expect(r.out).not.toContain(RELAY_SERVICE_ID)
  })
  test('a relay that never moves: gives up after ten minutes of ten-second looks, in plain words', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain("didn't update")
    expect(r.err).toContain('10 minutes')
    expect(r.sleeps).toHaveLength(60)
    expect(w.railway.redeploys()).toHaveLength(1)
  })
  test('a Railway error is one plain line, never the token or the body', async () => {
    const w = world({ relayRelease: '0.1.6', railway: { redeployError: 'Not Authorized' } })
    await connectProject(w)
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('Project-Access-Token')
    expect(r.err).toMatch(/refused|new token/)
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
    const down = world({ relayRelease: '0.1.6', railway: { redeployStatus: 502 } })
    await connectProject(down)
    const d = await cli(down, ['relay', 'update'])
    expect(d.code).toBe(1)
    expect(d.err).toContain("Railway isn't answering")
    expect(d.err).not.toContain('nope')
  })
  test('hostile text in a Railway error is cut and stripped of control characters', async () => {
    const w = world({
      relayRelease: '0.1.6',
      railway: { redeployError: `${FAKE_PROJECT_TOKEN} \u001b[31mboom\u0007 ${'x'.repeat(500)}` },
    })
    await connectProject(w)
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.err).not.toContain('\u001b')
    expect(r.err).not.toContain('\u0007')
    expect(r.err.length).toBeLessThan(600)
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
  })
  test('the token missing from the key store: a plain line asking to connect again', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    w.secrets.data.clear()
    w.railway.calls.length = 0
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('talos-app relay connect')
    expect(w.railway.calls).toHaveLength(0)
  })
  test('the releases list cannot be had: says so and sends nothing', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    const r = await cli(w, ['relay', 'update'], { feedUrl: 'http://127.0.0.1:9/x' })
    expect(r.code).toBe(1)
    expect(w.railway.redeploys()).toHaveLength(0)
  })
  test('the attempt is recorded for status, with no id or token', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    w.railway.onRedeploy = () => {
      w.relay.moveTo = '0.1.8'
    }
    await cli(w, ['relay', 'update'])
    const s = await cli(w, ['relay', 'status'])
    expect(s.out).toMatch(/last attempt: .*0\.1\.8/)
    expect(s.out).not.toContain(RELAY_SERVICE_ID)
    expect(existsSync(join(w.home, 'relay-auto.json'))).toBe(true)
    expect(readFileSync(join(w.home, 'relay-auto.json'), 'utf8')).not.toContain(FAKE_PROJECT_TOKEN)
    void writeFileSync
  })
  test('an update stops waiting after the Mac sleeps past the deadline', async () => {
    const { cmdRelay } = await import('../../src/relay/cli.ts')
    const { loadEnv } = await import('../../src/config.ts')
    const { toFake } = await import('./helpers.ts')
    const w = world()
    await connectProject(w)
    let now = Date.now()
    let sleeps = 0
    const io = {
      now: () => now,
      out() {},
      err() {},
      prompt: async () => '',
      // the first sleep is a suspension: the clock jumps 11 minutes while the relay stays behind
      sleep: async (ms: number) => {
        now += ++sleeps === 1 ? 11 * 60_000 : ms
      },
    }
    const code = await cmdRelay(loadEnv(w.env), ['update'], io, {
      secrets: w.secrets,
      railway: { fetch: toFake(w.railway.url) },
      feedUrl: w.feed.url,
    })
    expect(code).toBe(1)
    expect(w.railway.redeploys()).toHaveLength(1)
    expect(sleeps).toBe(1)
  })
  test('a changed relay host cannot trigger a redeploy of the old host', async () => {
    const { fakeRelay } = await import('./helpers.ts')
    const w = world()
    await connectProject(w)
    const replacement = fakeRelay('0.1.6')
    const newUrl = replacement.url.replace('127.0.0.1', 'localhost')
    const result = await cli(w, ['relay', 'update'], { env: { TALOS_APP_RELAY_URL: newUrl } })
    expect(result.code).toBe(1)
    expect(result.err).toContain('talos-app relay connect')
    expect(w.railway.redeploys().map((call) => call.variables.serviceId)).toEqual([])
  })
  test('a connection made from a pasted service ID (no domain) is guarded too', async () => {
    const { fakeRelay } = await import('./helpers.ts')
    const w = world({ railway: { relayDomain: 'nothing.example.test' } })
    const r = await cli(w, ['relay', 'connect'], { secret: FAKE_PROJECT_TOKEN, answers: [RELAY_SERVICE_ID, 'y'] })
    expect(r.code, r.all).toBe(0)
    expect(JSON.parse(readFileSync(join(w.home, 'relay-connect.json'), 'utf8')).domain).toBeUndefined()
    const replacement = fakeRelay('0.1.6')
    const newUrl = replacement.url.replace('127.0.0.1', 'localhost')
    const result = await cli(w, ['relay', 'update'], { env: { TALOS_APP_RELAY_URL: newUrl } })
    expect(result.code).toBe(1)
    expect(result.err).toContain('talos-app relay connect')
    expect(w.railway.redeploys()).toEqual([])
    const status = await cli(w, ['relay', 'status'], { env: { TALOS_APP_RELAY_URL: newUrl } })
    expect(status.out).toContain('Automatic relay updates are paused: the relay address changed.')
    expect(status.all).not.toContain('localhost')
  })
  const bareFields = {
    v: 1,
    project_id: PROJECT_ID,
    environment_id: ENV_ID,
    service_id: RELAY_SERVICE_ID,
    auto_update: true,
  }
  test('an app record without relay_host gets the configured host recorded, then the update goes ahead', async () => {
    const w = world({ relayRelease: '0.1.6' })
    const file = join(w.home, 'relay-connect.json')
    writeFileSync(file, JSON.stringify({ ...bareFields, via: 'app' }), { mode: 0o600 })
    const result = await cli(w, ['relay', 'update'])
    expect(result.all).not.toContain('talos-app relay connect')
    expect(result.out).toContain('relay: recorded the relay address for the app-made connection')
    expect(result.all).not.toContain('127.0.0.1')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.relay_host).toBe('127.0.0.1')
    expect(saved.via).toBe('app')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(existsSync(join(w.home, 'relay-redeploy-request.json'))).toBe(true)
  })
  test('a token record that names no relay host stays refused until a reconnect', async () => {
    const w = world()
    const file = join(w.home, 'relay-connect.json')
    writeFileSync(file, JSON.stringify({ ...bareFields, via: 'token', kind: 'project' }), { mode: 0o600 })
    const result = await cli(w, ['relay', 'update'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('talos-app relay connect')
    expect(JSON.parse(readFileSync(file, 'utf8')).relay_host).toBeUndefined()
    expect(existsSync(join(w.home, 'relay-redeploy-request.json'))).toBe(false)
    expect(w.railway.redeploys()).toEqual([])
  })
  test('a host that changes after the first read is caught by the re-read: nothing is redeployed', async () => {
    const w = world({ relayRelease: '0.1.6' })
    await connectProject(w)
    const file = join(w.home, 'relay-connect.json')
    // the connection is made again for another address while the health check is out
    w.relay.onHealth = () => {
      w.relay.onHealth = undefined
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), relay_host: 'other.example' }))
    }
    const result = await cli(w, ['relay', 'update'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('talos-app relay connect')
    expect(existsSync(join(w.home, 'relay-redeploy-request.json'))).toBe(false)
    expect(w.railway.redeploys()).toEqual([])
  })
  test('status of an unpinned app record says the address is recorded at the next check, not paused', async () => {
    const w = world()
    const file = join(w.home, 'relay-connect.json')
    writeFileSync(file, JSON.stringify({ ...bareFields, via: 'app' }), { mode: 0o600 })
    const status = await cli(w, ['relay', 'status'])
    expect(status.out).toContain('recorded at the next automatic check')
    expect(status.out).not.toContain('paused')
    // a token record with no address stays paused
    writeFileSync(file, JSON.stringify({ ...bareFields, via: 'token', kind: 'project' }), { mode: 0o600 })
    expect((await cli(w, ['relay', 'status'])).out).toContain('paused')
  })
  test('status promises a pin only for a host the pin can record', async () => {
    const w = world()
    const file = join(w.home, 'relay-connect.json')
    writeFileSync(file, JSON.stringify({ ...bareFields, via: 'app' }), { mode: 0o600 })
    // each of these addresses has a host the connection file would refuse (trailing dot, underscore, IPv6)
    for (const url of ['https://relay.example.com.', 'https://my_relay.example.com', 'https://[::1]:8443']) {
      w.env.TALOS_APP_RELAY_URL = url
      const out = (await cli(w, ['relay', 'status'])).out
      expect(out).toContain('paused')
      expect(out).not.toContain('recorded at the next automatic check')
    }
  })
  test('the same address is not paused in status', async () => {
    const w = world()
    await connectProject(w)
    expect((await cli(w, ['relay', 'status'])).out).not.toContain('paused')
  })
})
