// Who gets in without the owner: nobody.

import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveEnrollAuth, enrollAuthHash, enrollCodeId, newEnrollCode, ROUTE_LIST } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteDeviceUse, resetAuthImplementation, sessionActive } from '../../src/auth/contract.ts'
import { DEVICE_USE_INTERVAL_MS } from '../../src/auth/core.ts'
import { NoopTransport } from '../../src/core/push.ts'
import { loadEnv } from '../../src/env.ts'
import { type RunningRelay, startRelay } from '../../src/index.ts'
import { assertRouteTable, unlistedRoutes } from '../../src/route-table.ts'
import { buildApp } from '../../src/routes.ts'
import type { AppEnv } from '../../src/services.ts'
import { ORIGIN, startTestRelay } from '../core/harness.ts'
import { createFakeServices, TEST_DATA_KEY } from '../helpers/fake-services.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { afterEachReset, type Harness, makeHarness, newDevice, registerPasskey } from './helpers.ts'
import { softAuthenticator } from './soft-passkey.ts'

describe('revoke all review', () => {
  // Review fixes for "sign out everywhere" versus a pairing in progress (harness: the real auth module, an in-memory bus).
  afterEach(afterEachReset)

  describe('sign out everywhere: review fixes', () => {
    it('a passkey registered halfway through a cancelled pairing cannot sign in afterwards', async () => {
      const h = await makeHarness()
      const owner = await h.loginPinned('cred-owner')
      const stranger = softAuthenticator()
      await registerPasskey(h, stranger) // half 1; device/verify never ran
      expect(h.state.core.credential(stranger.credId)).toBeTruthy()
      expect((await h.post('/api/auth/logout-all', {}, owner)).status).toBe(204)
      expect(h.state.core.credential(stranger.credId)).toBeFalsy()
      const o = await h.post('/api/auth/login/options', {})
      const { challenge } = (await o.json()) as { challenge: string }
      const res = await h.post('/api/auth/login/verify', { response: stranger.assert(challenge) })
      expect(res.status).toBe(401)
    })

    it('the passkey of a device that was paired once survives, even while its registration code is still in the table', async () => {
      const h = await makeHarness()
      const owner = await h.loginPinned('cred-owner')
      await h.loginPinned('cred-paired')
      const dev = h.state.core.devices().find((d) => d.credentialId === 'cred-paired')!
      h.state.core.setPinned(dev.id, true)
      h.state.core.declineDevice(dev.id) // paired before, unpinned by an unanswered re-enroll
      h.state.core.db
        .prepare(
          'insert into auth_enroll_codes (code_id, code_auth_hash, label, created_at, expires_at, registered_credential_id) values (?, ?, ?, ?, ?, ?)',
        )
        .run('y', 'h2', null, 1, Date.now() + 1e6, 'cred-paired')
      expect((await h.post('/api/auth/logout-all', {}, owner)).status).toBe(204)
      expect(h.state.core.credential('cred-paired')).toBeTruthy()
    })
  })
})

describe('enroll clock skew', () => {
  // #2145: signed bridge HTTP allows 120 s of clock difference, so POST /bridge/enroll must too: the Mac sets a setup code's
  // expiry from its own clock. A fast clock must not make the code live longer than ten minutes on the relay's clock.
  afterEach(afterEachReset)

  const CODE_MS = 600_000

  /** What `talos-app enroll` sends from a Mac `aheadMs` ahead of the relay: now + 10 minutes, signed at the Mac's time. */
  async function enrollFrom(h: Harness, aheadMs: number, ttlMs = CODE_MS) {
    const macNow = h.fake.clock.now() + aheadMs
    const codeAuth = deriveEnrollAuth(newEnrollCode())
    const hash = enrollAuthHash(codeAuth)
    const r = await h.bridgePost(
      '/bridge/enroll',
      { code_id: enrollCodeId(hash), code_auth_hash: hash, expires_at: new Date(macNow + ttlMs).toISOString() },
      { ts: Math.floor(macNow / 1000) },
    )
    return { codeAuth, status: r.status, body: await r.json() }
  }

  it.each([-115, 0, 55, 90, 115, 120])('a Mac whose clock is %i s ahead can make a setup code', async (s) => {
    const h = await makeHarness()
    const { status, body } = await enrollFrom(h, s * 1000)
    expect({ status, body }).toEqual({ status: 200, body: { ok: true } })
  })

  it.each([55, 120])('a code made %i s ahead still stops working ten minutes later on the relay clock', async (s) => {
    const h = await makeHarness()
    const { codeAuth } = await enrollFrom(h, s * 1000)
    const start = h.fake.clock.now()
    h.fake.clock.advance(CODE_MS - 1000)
    expect((await h.post('/api/auth/enroll/options', { code_auth: codeAuth })).status).toBe(200)
    h.fake.clock.advance(1000)
    expect(h.fake.clock.now() - start).toBe(CODE_MS)
    expect((await h.post('/api/auth/enroll/options', { code_auth: codeAuth })).status).toBe(410)
  })
})

describe('csrf routes', () => {
  // Every state-changing route that takes the browser cookie must demand the CSRF header on the real relay.
  // The shared test auth turns the CSRF check into a no-op, so this file runs the real auth module.
  vi.setConfig({ testTimeout: t(30_000) })

  let r: RealRelay | null = null
  afterEach(async () => {
    await r?.stop()
    r = null
  })

  const fill = (p: string) => p.replace(/:[A-Za-z_]+/g, 'x0')
  const writes = ROUTE_LIST.filter(
    (x) => x.auth === 'session' && x.method !== 'GET' && x.path !== '/ws' && x.path !== '/bridge',
  )

  describe('CSRF on every cookie-authenticated write route', () => {
    it('a signed-in cookie without the CSRF header is refused on each, and with it the same call gets past the guard', async () => {
      r = await startRealRelay()
      for (const route of writes) {
        // A fresh session per route: logout routes end the session they are called with.
        const owner = await r.owner()
        const url = `${r.httpBase}${fill(route.path)}`
        const base = { Cookie: owner.cookie, Origin: ORIGIN, 'content-type': 'application/json' }
        const without = await fetch(url, { method: route.method, headers: base, body: '{}' })
        const refusal = await without.json().catch(() => null)
        expect([without.status, refusal], `${route.method} ${route.path} without the header`).toEqual([
          403,
          { error: 'csrf_header' },
        ])
        // Control: the identical call with the header is not stopped by the CSRF guard (it may fail later for other reasons).
        const withHeader = await fetch(url, {
          method: route.method,
          headers: { ...base, 'X-Talos-CSRF': '1' },
          body: '{}',
        })
        const body = (await withHeader.json().catch(() => ({}))) as { error?: string }
        expect(body.error, `${route.method} ${route.path} with the header`).not.toBe('csrf_header')
      }
    })
  })
})

describe('device last used', () => {
  // A device's "last used" time: written when the device is really in use (an authenticated request, a frame that shows a
  // person, a signed notification action), at most once per window, never for another device and never for a revoked one.
  // Not written by a socket upgrade or by the relay's own session checks (the real-socket cases are in
  // device-last-used-socket.test.ts).
  afterEach(afterEachReset)

  type H = Awaited<ReturnType<typeof makeHarness>>

  async function phone(h: H, name: string, credentialId = 'cred-1') {
    const d = await newDevice()
    h.state.core.upsertDevice({
      id: d.id as never,
      name,
      pubkeyJwk: d.jwk,
      credentialId,
      binding: 'b',
      codeId: `c-${d.id}`,
    })
    h.state.core.setPinned(d.id, true)
    return { ...d, cookie: h.login(credentialId, d.id) }
  }
  const lastUsed = (h: H, id: string) => h.state.core.device(id)?.lastUsedAt ?? null
  const writes = (h: H) => h.state.core.db.prepare('select total_changes()').pluck().get() as number

  describe('last used is written on real device activity', () => {
    it('the session check never stamps; an explicit use does, once per window', async () => {
      const h = await makeHarness()
      const a = await phone(h, 'Phone A')
      const session = {
        sessionId: h.state.core.lookupSession(a.cookie.split('=')[1] as string)?.id as string,
        deviceId: a.id,
      }
      const before = writes(h)
      for (let i = 0; i < 200; i++) expect(sessionActive(session)).toBe(true)
      expect(lastUsed(h, a.id)).toBeNull()
      expect(writes(h)).toBe(before)

      noteDeviceUse(a.id)
      const first = lastUsed(h, a.id)
      expect(first).toBe(h.fake.clock.now())
      const afterFirst = writes(h)
      h.fake.clock.advance(DEVICE_USE_INTERVAL_MS - 1)
      for (let i = 0; i < 50; i++) noteDeviceUse(a.id)
      expect(lastUsed(h, a.id)).toBe(first)
      expect(writes(h)).toBe(afterFirst)
      h.fake.clock.advance(2)
      noteDeviceUse(a.id)
      expect(lastUsed(h, a.id)).toBe(h.fake.clock.now())
      expect(writes(h)).toBe(afterFirst + 1)
      noteDeviceUse(null) // a session with no device is a no-op, not a throw
    })
  })
})

describe('upgrade refusals', () => {
  // A websocket upgrade the relay refuses (403 foreign Origin, 401 no cookie, 429 over the /bridge upgrade budget), answered by a
  // TCP reset from the client (what a dropped phone does), must not crash the relay: an unhandled 'error' on the raw socket once
  // killed the whole process. No credentials are needed. Ports the old browser-lane spec bughunt-crash (BUG D1 to D3), here
  // against the real relay in-process: an uncaught exception would surface as an uncaughtException on this process.
  const ORIGIN = 'https://relay.example.com'

  let relay: RunningRelay
  let dir: string
  let uncaught: unknown[]
  const onUncaught = (e: unknown) => uncaught.push(e)

  beforeEach(async () => {
    uncaught = []
    process.on('uncaughtException', onUncaught)
    dir = mkdtempSync(join(tmpdir(), 'talos-crash-'))
    relay = await startRelay({
      env: loadEnv({
        NODE_ENV: 'development', // the production auth module (test-auth is refused outside NODE_ENV=test)
        DATA_DIR: dir,
        PUBLIC_ORIGIN: ORIGIN,
        RP_ID: 'relay.example.com',
        DATA_KEY: TEST_DATA_KEY,
        TRUST_PROXY_HOPS: '1',
        LOG_LEVEL: 'silent',
      }),
      host: '127.0.0.1',
      port: 0,
      transport: new NoopTransport(),
    })
  })
  afterEach(async () => {
    process.off('uncaughtException', onUncaught)
    await relay.stop()
    resetAuthImplementation()
    rmSync(dir, { recursive: true, force: true })
  })

  /** Sends a raw upgrade request, reads the status line, then resets the TCP connection. */
  function refusedUpgradeThenReset(path: string, headers: Record<string, string> = {}): Promise<string> {
    return new Promise((resolve) => {
      const s = net.connect(relay.port, '127.0.0.1', () => {
        const extra = Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join('')
        s.write(
          `GET ${path} HTTP/1.1\r\nHost: relay.example.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
        )
      })
      s.once('data', (d) => {
        const line = d.toString().split('\r\n')[0] ?? ''
        s.resetAndDestroy()
        resolve(line)
      })
      s.on('error', () => {})
    })
  }

  async function stillServing(): Promise<boolean> {
    await new Promise((r) => setTimeout(r, t(300))) // a reset is noticed by the relay a moment after it
    try {
      return (await fetch(`http://127.0.0.1:${relay.port}/healthz`)).ok && uncaught.length === 0
    } catch {
      return false
    }
  }

  describe('a refused websocket upgrade followed by a TCP reset', () => {
    it('/ws with a foreign Origin: 403, and the relay keeps serving', async () => {
      const line = await refusedUpgradeThenReset('/ws', { Origin: 'https://evil.example' })
      expect(line).toContain('403')
      expect(await stillServing(), String(uncaught[0])).toBe(true)
    })

    it('/ws with no cookie: 401, and the relay keeps serving', async () => {
      const line = await refusedUpgradeThenReset('/ws', { Origin: ORIGIN })
      expect(line).toContain('401')
      expect(await stillServing(), String(uncaught[0])).toBe(true)
    })

    it('/bridge over its upgrade budget: 429 (a stranger needs no key to get there), and the relay keeps serving', async () => {
      let line = ''
      for (let i = 0; i < 12 && !line.includes('429'); i++) {
        line = await refusedUpgradeThenReset('/bridge', { 'X-Forwarded-For': '198.51.100.9' })
      }
      expect(line).toContain('429')
      expect(await stillServing(), String(uncaught[0])).toBe(true)
    })
  })
})

describe('route table', () => {
  // FOLLOWUPS PR2 "no default-deny on /api/*": a route that is not in the protocol's route table stops the relay from
  // starting, so no endpoint can ship without a declared login rule.
  describe('route table', () => {
    it('every route the real modules register is in the protocol table', () => {
      const app = buildApp(createFakeServices().services)
      expect(unlistedRoutes(app)).toEqual([])
    })

    it("every auth:'session' row answers an anonymous caller with exactly 401 (the declared guard is enforced)", async () => {
      const relay = await startTestRelay()
      try {
        const fill = (path: string) => path.replace(':id', 'x0').replace(/:[a-z_]+/g, 'x0')
        let checked = 0
        for (const r of ROUTE_LIST) {
          if (r.auth !== 'session' || r.path === '/ws' || r.path === '/bridge') continue
          const res = await fetch(`${relay.httpBase}${fill(r.path)}`, {
            method: r.method,
            headers: { Origin: 'https://relay.example.com', 'X-Talos-CSRF': '1', 'content-type': 'application/json' },
            ...(r.method === 'GET' ? {} : { body: '{}' }),
          })
          expect(res.status, `${r.method} ${r.path}`).toBe(401)
          checked++
        }
        expect(checked).toBeGreaterThan(20)
      } finally {
        await relay.stop()
      }
    })

    it('an unlisted route under a guarded prefix is caught, whatever its method', () => {
      const app = new Hono<AppEnv>()
      app.get('/api/secret', (c) => c.json({ oops: true }))
      app.post('/bridge/backdoor', (c) => c.json({}))
      app.all('/hook/x/y/z', (c) => c.json({}))
      app.get('/media/:id/extra', (c) => c.json({}))
      expect(unlistedRoutes(app)).toEqual([
        'ALL /hook/x/y/z',
        'GET /api/secret',
        'GET /media/:id/extra',
        'POST /bridge/backdoor',
      ])
      expect(() => assertRouteTable(app)).toThrow(/default-deny/)
    })

    it('a listed path with the wrong method is caught too', () => {
      const app = new Hono<AppEnv>()
      app.delete('/api/me', (c) => c.json({}))
      expect(unlistedRoutes(app)).toEqual(['DELETE /api/me'])
    })
  })
})
