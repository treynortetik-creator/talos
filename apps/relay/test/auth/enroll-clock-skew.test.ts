// #2145: signed bridge HTTP allows 120 s of clock difference, so POST /bridge/enroll must too: the Mac sets a setup code's
// expiry from its own clock. A fast clock must not make the code live longer than ten minutes on the relay's clock.
import { deriveEnrollAuth, enrollAuthHash, enrollCodeId, newEnrollCode } from '@talos-app/protocol'
import { afterEach, expect, it } from 'vitest'
import { afterEachReset, type Harness, makeHarness } from './helpers.ts'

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
