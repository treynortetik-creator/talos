// What an anonymous caller gets from the REAL relay (the production auth module: NODE_ENV is not "test", so a test-auth hook would be refused at boot). Ports the cases of the old browser spec "09-security-surface" that needed no browser: the test-auth headers do nothing, and the websocket upgrade refuses a missing cookie, a forged cookie and a foreign Origin. The route-by-route default-deny is in enroll-session.test.ts; POST /bridge/join is in join.test.ts.

import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceKey, generateBridgeKey } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { authState } from '../../src/auth/state.ts'
import { COOKIE_NAME } from '../../src/auth/util.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { TEST_DATA_KEY } from '../helpers/fake-services.ts'
import { afterEachReset, makeHarness } from './helpers.ts'

const ORIGIN = 'https://relay.example.com'
const EVIL = 'https://evil.example.net'

let relay: RunningRelay
let dir: string
let base: string

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'talos-anon-'))
  const bridgeKey = await generateBridgeKey()
  relay = await startRelay({
    env: loadEnv({
      NODE_ENV: 'development', // not 'test': test-auth is refused here, so this is the production auth module
      DATA_DIR: dir,
      PUBLIC_ORIGIN: ORIGIN,
      RP_ID: 'relay.example.com',
      DATA_KEY: TEST_DATA_KEY,
      BRIDGE_PUBKEY: bridgeKey.publicKeyB64,
      LOG_LEVEL: 'silent',
    }),
    host: '127.0.0.1',
    port: 0,
    transport: new NoopTransport(),
  })
  base = `http://127.0.0.1:${relay.port}`
})
afterEach(async () => {
  await relay.stop()
  resetAuthImplementation()
  rmSync(dir, { recursive: true, force: true })
})

/** A hand-written websocket upgrade: the status the relay answers with (101 would be an upgrade). */
function upgrade(path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
      },
    })
    req.on('upgrade', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode ?? 0)
    })
    req.on('response', (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

describe('the test-auth headers do nothing in a relay that is not under test', () => {
  const attempts: Array<Record<string, string>> = [
    { 'x-test-session': 'none' },
    { 'X-Test-Session': 'd_aaaaaaaaaaaaaaaaaaaa' },
    { 'X-Test-Session': 'owner' },
    { 'x-test-bridge': '1' },
  ]

  it.each(attempts)(
    '%o: /api/me and the data routes answer 401, and /ws does not upgrade (/bridge upgrades and then needs a signed hello: bridge-auth.test.ts)',
    async (h) => {
      for (const path of ['/api/me', '/api/devices', '/api/inbox', '/api/connections']) {
        const res = await fetch(`${base}${path}`, { headers: { ...h, Origin: ORIGIN } })
        expect(res.status, path).toBe(401)
      }
      const write = await fetch(`${base}/api/connections`, {
        method: 'POST',
        headers: { ...h, Origin: ORIGIN, 'X-Talos-CSRF': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ integration: 'generic', name: 'x' }),
      })
      expect(write.status).toBe(401)
      expect(await upgrade('/ws', { ...h, Origin: ORIGIN })).toBe(401)
    },
  )
})

describe('the websocket upgrade, for a session cookie and an Origin', () => {
  afterEach(afterEachReset)

  it('refuses no cookie, a forged cookie and a foreign Origin, with or without a real cookie; only the real pair upgrades', async () => {
    // the real /ws of the real relay (the harness below replaces its auth)
    const core = authState(relay.services).core
    const key = await createDeviceKey()
    core.addCredential({ credentialId: 'c1', publicKey: new Uint8Array([1]), counter: 0, deviceName: 'p' })
    const id = key.deviceId as never
    core.upsertDevice({ id, name: 'Phone', pubkeyJwk: key.publicJwk, credentialId: 'c1', binding: 'c1', codeId: 'c1' })
    core.setPinned(key.deviceId, true)
    const real = `${COOKIE_NAME}=${core.createSession('c1', key.deviceId)}`
    expect(await upgrade('/ws', { Origin: EVIL, Cookie: real })).toBe(403)
    expect(await upgrade('/ws', { Cookie: real })).toBe(403)
    expect(await upgrade('/ws', { Origin: ORIGIN, Cookie: real })).toBe(101)
    const h = await makeHarness()
    const cookie = h.login()
    const probe = (headers: Record<string, string>) => h.app.request('/probe/ws', { headers })
    expect((await probe({ Origin: ORIGIN })).status).toBe(401) // no cookie
    expect([401, 403]).toContain((await probe({ Origin: EVIL })).status) // no cookie, foreign Origin
    expect((await probe({ Origin: ORIGIN, Cookie: `${COOKIE_NAME}=forged` })).status).toBe(401)
    expect((await probe({ Origin: EVIL, Cookie: cookie })).status).toBe(403) // the real cookie from a foreign page
    expect((await probe({ Cookie: cookie })).status).toBe(403) // no Origin at all
    expect((await probe({ Origin: ORIGIN, Cookie: cookie })).status).toBe(200) // the control
  })
})
