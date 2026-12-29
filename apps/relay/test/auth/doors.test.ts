// Who gets in without the owner: nobody.

import { deriveEnrollAuth, enrollAuthHash, enrollCodeId, newEnrollCode, ROUTE_LIST } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ORIGIN, startTestRelay } from '../core/harness.ts'
import { type RealRelay, startRealRelay } from '../review/real-relay.ts'
import { afterEachReset, type Harness, makeHarness } from './helpers.ts'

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

it("every auth:'session' row answers an anonymous caller with exactly 401 (the declared guard is enforced)", async () => {
  const relay = await startTestRelay()
  try {
    const fill = (path: string) => path.replace(':id', 'x0').replace(/:[a-z_]+/g, 'x0')
    for (const r of ROUTE_LIST) {
      if (r.auth !== 'session' || r.path === '/ws' || r.path === '/bridge') continue
      const res = await fetch(`${relay.httpBase}${fill(r.path)}`, {
        method: r.method,
        headers: { Origin: 'https://relay.example.com', 'X-Talos-CSRF': '1', 'content-type': 'application/json' },
        ...(r.method === 'GET' ? {} : { body: '{}' }),
      })
      expect(res.status, `${r.method} ${r.path}`).toBe(401)
    }
  } finally {
    await relay.stop()
  }
})
