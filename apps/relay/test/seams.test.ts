import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import {
  guardWsUpgrade,
  requireSession,
  resetAuthImplementation,
  verifyBridgeHello,
  verifyBridgeHttp,
} from '../src/auth/contract.ts'
import { registerModules } from '../src/modules.ts'
import type { AppEnv } from '../src/services.ts'
import { createFakeServices, testEnv } from './helpers/fake-services.ts'
import { installTestAuth, testAppHeaders } from './helpers/test-auth.ts'

afterEach(() => resetAuthImplementation())

function guardApp() {
  const f = createFakeServices()
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('services', f.services)
    await next()
  })
  app.get('/secret', requireSession, (c) => c.text('ok'))
  app.get('/ws', async (c) => {
    const r = await guardWsUpgrade(c)
    return r instanceof Response ? r : c.json(r)
  })
  app.post('/hash', async (c) => {
    const body = new Uint8Array(await c.req.arrayBuffer())
    return c.json(await verifyBridgeHttp(c, body))
  })
  return { app, f }
}

describe('relay seams', () => {
  it('guards deny everything until WP2 installs an implementation', async () => {
    const { app } = guardApp()
    expect((await app.request('/secret', { headers: { 'X-Test-Session': 'none' } })).status).toBe(401)
    expect((await app.request('/ws', { headers: testAppHeaders('https://relay.example.com') })).status).toBe(401)
    expect(
      (
        await verifyBridgeHello({
          hello: { key_id: '0'.repeat(16), sig: 'x' },
          challenge: { nonce: 'n', relay_host: 'h', server_time: 1 },
          ip: '203.0.113.9',
        })
      ).ok,
    ).toBe(false)
  })

  it('X-Test-Session works only when test auth is installed', async () => {
    const { app } = guardApp()
    installTestAuth()
    expect((await app.request('/secret', { headers: { 'X-Test-Session': 'none' } })).status).toBe(200)
    expect((await app.request('/secret')).status).toBe(401)
  })

  it('registerModules boots in test, and refuses to boot with the test hook outside NODE_ENV=test', async () => {
    installTestAuth()
    await expect(registerModules(createFakeServices().services)).resolves.toBeUndefined()
    const prod = createFakeServices().services
    prod.env = testEnv({
      NODE_ENV: 'production',
      VAPID_PUBLIC_KEY: 'a',
      VAPID_PRIVATE_KEY: 'b',
      VAPID_SUBJECT: 'mailto:owner@example.com',
    })
    await expect(registerModules(prod)).rejects.toThrow(/refusing to boot/)
    resetAuthImplementation()
    await expect(registerModules(prod)).resolves.toBeUndefined()
  })
})
