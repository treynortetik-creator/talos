// `talos-app relay update`: one redeploy, then watch the relay's /healthz until it is on the new release.
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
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
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
  })
  test('a Railway error is one plain line, never the token or the body', async () => {
    const w = world({ relayRelease: '0.1.6', railway: { redeployError: 'Not Authorized' } })
    await connectProject(w)
    const r = await cli(w, ['relay', 'update'])
    expect(r.code).toBe(1)
    expect(r.all).not.toContain(FAKE_PROJECT_TOKEN)
    const down = world({ relayRelease: '0.1.6', railway: { redeployStatus: 502 } })
    await connectProject(down)
    const d = await cli(down, ['relay', 'update'])
    expect(d.code).toBe(1)
    expect(d.err).not.toContain('nope')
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
    expect(w.railway.redeploys()).toEqual([])
    const status = await cli(w, ['relay', 'status'], { env: { TALOS_APP_RELAY_URL: newUrl } })
    expect(status.all).not.toContain('localhost')
  })
  const bareFields = {
    v: 1,
    project_id: PROJECT_ID,
    environment_id: ENV_ID,
    service_id: RELAY_SERVICE_ID,
    auto_update: true,
  }
  test('a token record that names no relay host stays refused until a reconnect', async () => {
    const w = world()
    const file = join(w.home, 'relay-connect.json')
    writeFileSync(file, JSON.stringify({ ...bareFields, via: 'token', kind: 'project' }), { mode: 0o600 })
    const result = await cli(w, ['relay', 'update'])
    expect(result.code).toBe(1)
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
    expect(existsSync(join(w.home, 'relay-redeploy-request.json'))).toBe(false)
    expect(w.railway.redeploys()).toEqual([])
  })
})
