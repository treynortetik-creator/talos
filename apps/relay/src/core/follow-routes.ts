// POST /api/push/activity: a phone's Live Activity tokens for the Lock Screen box (#1713; protocol follow.ts `push.activity`).
// The same checks as the APNs token route next to it, in the same order: this session's own pinned device, signed by that device's key,
// fresh within two minutes, used once. The relay keeps nothing from an unsigned or replayed request.
import { ActivityRegistration, FollowBoxPost, verifyOwnerFrame } from '@talos-app/protocol'
import type { Hono } from 'hono'
import { getSession, rateLimit, requireCsrf, requireSession, sessionActive } from '../auth/contract.ts'
import type { AppEnv } from '../services.ts'
import { bodyTimeout, lateRequest, limitBody } from './body-guard.ts'
import { acceptBoxToken, acceptEndingToken, putFollowTokens } from './follow-store.ts'
import { type CoreRuntime, runtimeOf } from './runtime.ts'
import { burnNonce, signedTsFresh } from './signed-nonce.ts'

export function registerFollowRoutes(routes: Hono<AppEnv>): void {
  routes.post('/api/push/activity', requireSession, requireCsrf, rateLimit('push_apns'), async (c) => {
    const raw: unknown = await c.req.json().catch(() => null)
    const parsed = ActivityRegistration.safeParse(raw)
    if (!parsed.success) return c.json({ error: 'bad_request' }, 400)
    const reg = parsed.data
    const services = c.get('services')
    const rt: CoreRuntime = runtimeOf(services)
    const session = getSession(c)
    if (!session?.deviceId || session.deviceId !== reg.device_id) return c.json({ error: 'wrong_device' }, 403)
    // the RAW object is verified (zod must not touch what was signed)
    const row = services.db
      .prepare('select pubkey_jwk from auth_devices where id = ? and pinned = 1 and revoked = 0')
      .get(reg.device_id) as { pubkey_jwk: string } | undefined
    let jwk: unknown = null
    try {
      jwk = row ? JSON.parse(row.pubkey_jwk) : null
    } catch {
      jwk = null
    }
    if (
      !row ||
      jwk === null ||
      typeof jwk !== 'object' ||
      !(await verifyOwnerFrame(raw as Record<string, unknown>, jwk as never))
    )
      return c.json({ error: 'bad_signature' }, 401)
    if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401) // a sign-out landed while the body and signature were pending
    const now = services.clock.now()
    if (!signedTsFresh(reg.ts, now)) return c.json({ error: 'stale' }, 400)
    if (!burnNonce(services.db, `${reg.device_id}:${reg.nonce}`, now)) return c.json({ error: 'replay' }, 409)
    const ctx = { db: services.db, crypto: services.crypto, clock: services.clock }
    if (reg.op === 'unregister') {
      await rt.follow.endAndForget(reg.device_id) // an end goes to the box that is showing, then its tokens go
      return c.body(null, 204)
    }
    if (!rt.push.apnsConfigured) return c.json({ error: 'not_configured' }, 409)
    putFollowTokens(ctx, {
      deviceId: reg.device_id,
      env: reg.env as 'sandbox' | 'production',
      ...(reg.mark ? { mark: reg.mark } : {}),
      ...(reg.start_token ? { startToken: reg.start_token } : {}),
      ...(reg.activity_token ? { activityToken: reg.activity_token } : {}),
      ...(reg.ended_token ? { endedToken: reg.ended_token } : {}),
    })
    rt.follow.kick() // a new box token: show it what is true now
    return c.body(null, 204)
  })

  // The app hands over the box's own token without a page (#1713). No cookie is read and no signature: the one-time ticket from the box's own
  // start push is the credential, and it names no phone. A wrong, expired, voided or used-up ticket, a wrong mark and a malformed body are one
  // and the same 401, which says nothing about what the route expects. Nothing about the request (ticket, token, mark) is logged.
  routes.post(
    '/api/push/activity/box',
    rateLimit('follow_box'),
    limitBody(() => 2048),
    bodyTimeout(),
    async (c) => {
      const raw: unknown = await c.req.json().catch(() => null)
      if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
      const parsed = FollowBoxPost.safeParse(raw)
      const refused = () => c.json({ error: 'unauthorized' }, 401)
      if (!parsed.success) return refused()
      const services = c.get('services')
      const rt: CoreRuntime = runtimeOf(services)
      const fctx = { db: services.db, crypto: services.crypto, clock: services.clock }
      // a live ticket first; else the ticket of a removed phone's box (accepted there only to end that box)
      const out = acceptBoxToken(fctx, parsed.data)
      const done = out.ok ? out : acceptEndingToken(fctx, parsed.data)
      if (!done.ok) return refused()
      if (done.kick) rt.follow.kick()
      return c.body(null, 204)
    },
  )
}
