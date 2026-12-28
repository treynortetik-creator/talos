// POST /bridge/join: a Mac with no key on this relay yet trades a one-time invite code for a place as THE bridge. No cookie and
// no bridge signature (it has no trusted key yet): the credential is the code plus the new key's own signature over
// `talos-join/1|<relay host>|<code>`, so a code alone cannot enrol a key its holder does not control. Rate limited under `auth`.
//
// Order of checks: body shape; the code (matched against every stored hash in constant time); the host the joiner typed (it must
// be this relay's, else wrong_host); the signature over that host and the code; then, inside one
// transaction (join-store.ts), used or expired, a Mac already enrolled, and burn-the-code-and-store-the-key. A code used by the
// SAME key is answered ok again with the same fingerprint, so a lost response is recoverable; any other key is told `used`.
// The code is never logged. A wrong code and a wrong signature are the same answer.
//
// A relay that already has a Mac answers `has_mac`, unless the caller shows it may replace that Mac: (a) the same key as the one enrolled
// (its join signature already proves it holds it); (b) `replace_sig`, made by the enrolled key over host, code and the NEW key, so it is
// good for this one invite and this one new key only; (c) the owner set JOIN_CODE_REPLACES to the first 8 hex of this one invite's hash. A wrong or
// missing proof is just `has_mac`. The swap is one transaction that burns the code, deletes the old keys and stores the new one.
import { Buffer } from 'node:buffer'
import { bridgeKeyFingerprintFromB64, routes as R, verifyJoin, verifyJoinReplace } from '@talos-app/protocol'
import { type Context, Hono } from 'hono'
import { bodyTimeout, limitBody } from '../core/body-guard.ts'
import { keepAddress } from '../own-setup.ts'
import type { AppEnv } from '../services.ts'
import { implFor } from './impl.ts'
import { findJoinCodeHash, type Retire, replaceArmed, sameText } from './join-store.ts'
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
    const { code, pubkey, sig, host, replace_sig } = b.data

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

    // Only a relay that has a Mac needs a reason to let a join replace it, and never while the env key is forced (it would win back).
    let retire: Retire | undefined
    const active =
      core.hasBridgeKey() && !(services.env.BRIDGE_PUBKEY_FORCE && services.env.BRIDGE_PUBKEY) ? core.activeKey() : null
    if (active) {
      if (replaceArmed(codeHash, services.env.JOIN_CODE_REPLACES)) retire = 'owner'
      else if (sameText(active.publicKeyB64, pubkey)) retire = { keyId: active.keyId }
      else if (replace_sig && (await verifyJoinReplace(active.publicKeyB64, host, code, pubkey, replace_sig)))
        retire = { keyId: active.keyId }
    }
    const r = core.redeemJoin(codeHash, pubkey, retire)
    if (!r.ok) return refuse(r.reason)
    services.log.info({ key_id: r.keyId }, 'bridge key enrolled by join code')
    try {
      if (services.env.OWN_FILE) keepAddress(services.env.OWN_FILE, origin)
    } catch (e) {
      services.log.warn({ err: (e as Error).name }, 'the address was not kept; the join stands')
    }
    // a replaced key: its open socket closes now, as after /bridge/rotate. Only a call that really swapped: an answer to a late replay of an
    // old, spent join is ok too, and must not close the socket of the key the Mac has now.
    if (r.replaced) services.onBridgeKeyRotated?.(r.keyId)
    return c.json({ ok: true, fp: bridgeKeyFingerprintFromB64(pubkey) })
  },
)
