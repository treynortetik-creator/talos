// POST /bridge/join: a Mac with no key on this relay yet trades a one-time invite code for a place as THE bridge. No cookie and
// no bridge signature (it has no trusted key yet): the credential is the code plus the new key's own signature over
// `talos-join/1|<relay host>|<code>`, so a code alone cannot enrol a key its holder does not control. Rate limited under `auth`.
//
// Order of checks: body shape; the code (matched against every stored hash in constant time); the host the joiner typed (it must
// be this relay's, else wrong_host); the signature over that host and the code; then, inside one
// transaction (join-store.ts), used or expired, a Mac already enrolled, and burn-the-code-and-store-the-key. A code used by the
// SAME key is answered ok again with the same fingerprint, so a lost response is recoverable; any other key is told `used`.
// The code is never logged. A wrong code and a wrong signature are the same answer.
import { Buffer } from 'node:buffer'
import { bridgeKeyFingerprintFromB64, routes as R, verifyJoin } from '@talos-app/protocol'
import { type Context, Hono } from 'hono'
import { bodyTimeout, limitBody } from '../core/body-guard.ts'
import type { AppEnv } from '../services.ts'
import { implFor } from './impl.ts'
import { findJoinCodeHash } from './join-store.ts'
import { authState } from './state.ts'
import { relayHost } from './util.ts'

export const joinRoutes = new Hono<AppEnv>()

/** The body is a few hundred bytes. */
const JOIN_BODY_CAP = 2048

const state = (c: Context<AppEnv>) => authState(c.get('services'))

type Reason = 'used' | 'expired' | 'invalid' | 'has_mac' | 'wrong_host' | 'revoked'
const STATUS: Record<Reason, 400 | 403 | 409 | 410> = {
  invalid: 403,
  used: 409,
  has_mac: 409,
  expired: 410,
  revoked: 410,
  wrong_host: 400,
}

joinRoutes.post(
  R.bridgeJoin.path,
  limitBody(() => JOIN_BODY_CAP),
  bodyTimeout(),
  (c, next) => implFor(state(c)).rateLimit('auth')(c, next),
  async (c) => {
    const { core, services } = state(c)
    const refuse = (reason: Reason) => c.json({ ok: false, reason }, STATUS[reason])
    let raw: unknown
    try {
      raw = JSON.parse(Buffer.from(await c.req.arrayBuffer()).toString('utf8'))
    } catch {
      return c.json({ ok: false, reason: 'invalid' }, 400)
    }
    const b = R.bridgeJoin.req.safeParse(raw)
    if (!b.success) return c.json({ ok: false, reason: 'invalid' }, 400)
    const { code, pubkey, sig, host } = b.data

    const codeHash = findJoinCodeHash(core.db, code)
    if (!codeHash) return refuse('invalid')
    // The joiner names the host it typed, and signs it. It must be this relay's: an invite for another address is told so, plainly.
    const origin = services.env.PUBLIC_ORIGIN
    if (host !== relayHost(origin) && host !== new URL(origin).hostname) {
      // the log names what this relay expected, so whoever runs it can see what the invite should have said
      services.log.warn(
        { expected_host: relayHost(origin), got_host: host.slice(0, 260) },
        'join refused: the invite names another host',
      )
      return refuse('wrong_host')
    }
    if (!(await verifyJoin(pubkey, host, code, sig))) return refuse('invalid')

    const r = core.redeemJoin(codeHash, pubkey)
    if (!r.ok) return refuse(r.reason)
    services.log.info({ key_id: r.keyId }, 'bridge key enrolled by join code')
    return c.json({ ok: true, fp: bridgeKeyFingerprintFromB64(pubkey) })
  },
)
