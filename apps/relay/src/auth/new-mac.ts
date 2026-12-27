// A new Mac takes over the agent without the old Mac's key. Three parties, three proofs, and the key changes only after all of them:
//   1. the new Mac (POST /bridge/new-mac) signs a request with a key it just made. That alone shows nobody anything.
//   2. the owner signs in with a passkey in a browser on that Mac (/api/auth/new-mac/*). Only now do the connected devices see it.
//   3. one connected device answers (/api/new-mac/*). A yes needs a passkey in that moment and the device's own key; both cover this request.
// Each passkey challenge is stored with a purpose that names the request, so one made for a sign-in, another request or another session does
// not fit. Everything read before an await is read again in the transaction that acts on it (new-mac-store.ts). No route here takes a
// bridge signature, and nothing about a request goes to a Mac, so the agent, its threads and linked agents have no way in.
import { Buffer } from 'node:buffer'
import { generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server'
import {
  NEW_MAC_DEVICES_MAX,
  NEW_MAC_SKEW_S,
  type NewMacDeviceT,
  type NewMacStatusT,
  newMacName,
  newMacProofId,
  newMacWords,
  routes as R,
  verifyDeviceProof,
  verifyNewMac,
} from '@talos-app/protocol'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { bodyTimeout, limitBody, smallBodyGuard } from '../core/body-guard.ts'
import { mkFrame } from '../core/util.ts'
import type { AppEnv } from '../services.ts'
import type { DeviceRow } from './core.ts'
import { implFor, sessionFor } from './impl.ts'
import {
  askingNewMac,
  lastMove,
  MAC_APP_NAME,
  movedReason,
  newMac,
  refuseNewMac,
  type ShowOutcome,
  showNewMac,
  startNewMac,
  stateOf,
} from './new-mac-store.ts'
import { authState } from './state.ts'
import { relayHost, sessionIdleMs } from './util.ts'

export const newMacRoutes = new Hono<AppEnv>()

const state = (c: Context<AppEnv>) => authState(c.get('services'))
const rate = (name: string) => (c: Context<AppEnv>, next: () => Promise<void>) =>
  implFor(state(c)).rateLimit(name)(c, next)
const csrf = (c: Context<AppEnv>, next: () => Promise<void>) => implFor(state(c)).requireCsrf(c, next)
const session = (c: Context<AppEnv>, next: () => Promise<void>) => implFor(state(c)).requireSession(c, next)
const iso = (ms: number) => new Date(ms).toISOString()

async function body<S extends z.ZodType>(c: Context<AppEnv>, schema: S): Promise<z.infer<S> | null> {
  try {
    const r = schema.safeParse(JSON.parse(Buffer.from(await c.req.arrayBuffer()).toString('utf8')))
    return r.success ? r.data : null
  } catch {
    return null
  }
}

// ---- 1. the new Mac ---------------------------------------------------------------------------------------------

newMacRoutes.post(
  R.newMacAsk.path,
  limitBody(() => 2048),
  bodyTimeout(),
  async (c) => {
    const { core, services, limiter } = state(c)
    const refuse = (reason: string, status: 400 | 403 | 409 | 410) => c.json({ ok: false, reason }, status)
    // a request that asks how it stands comes every few seconds; a new one is rare
    const b = await body(c, R.newMacAsk.req)
    const taken = implFor(state(c)).takeRate?.(c, b?.id ? 'new_mac_poll' : 'new_mac') ?? limiter.take('new_mac', '*')
    if (!taken.ok) {
      c.header('Retry-After', String(taken.retryAfterS))
      return c.json({ error: 'rate_limited' }, 429)
    }
    if (!b) return refuse('invalid', 400)
    const now = services.clock.now()
    const origin = services.env.PUBLIC_ORIGIN
    if (b.host !== relayHost(origin) && b.host !== new URL(origin).hostname) return refuse('wrong_host', 400)
    if (Math.abs(Math.floor(now / 1000) - b.ts) > NEW_MAC_SKEW_S) return refuse('invalid', 403)
    if (!(await verifyNewMac(b, b.sig))) return refuse('invalid', 403)
    if (b.id) {
      const r = newMac(core.db, b.id, b.pubkey)
      if (!r) return refuse('gone', 410)
      return c.json({
        ok: true,
        id: r.id,
        nonce: r.nonce,
        state: stateOf(r, now),
        expires_at: iso(r.expires_at),
        ...(r.no_device ? { no_device: true } : {}),
        ...connected(core, b.pubkey),
      })
    }
    if (services.env.BRIDGE_PUBKEY_FORCE && services.env.BRIDGE_PUBKEY) return refuse('fixed_key', 409)
    const active = core.activeKey()
    if (!active) return refuse('no_mac', 409)
    // its yes came and the answer was lost (Talos was closed on the new Mac): it IS the Mac already
    if (active.publicKeyB64 === b.pubkey)
      return c.json({ ok: true, id: '', nonce: '', state: 'yes', expires_at: iso(now), ...connected(core, b.pubkey) })
    const r = startNewMac(core.db, { pubkey: b.pubkey, name: newMacName(b.name), oldKeyId: active.keyId, now })
    return c.json({ ok: true, id: r.id, nonce: r.nonce, state: 'new', expires_at: iso(r.expires_at) })
  },
)

/**
 * The paired devices, for the Mac that took over: it has no list of its own, and without their keys it would refuse what they send. Only
 * the key that is the Mac's now gets them.
 */
function connected(core: ReturnType<typeof state>['core'], pubkey: string): { devices?: NewMacDeviceT[] } {
  if (core.activeKey()?.publicKeyB64 !== pubkey) return {}
  const paired = core.devices().filter((d) => d.pinned && !d.revoked)
  return {
    devices: paired.slice(-NEW_MAC_DEVICES_MAX).map((d) => ({ id: d.id, name: d.name, pubkey_jwk: d.pubkeyJwk })),
  }
}

// ---- the passkey ------------------------------------------------------------------------------------------------

type Passkey = { credentialId: string; challenge: string }

/** Checks a passkey answer to a challenge made for `purpose` (and `sessionId`), once. The person was asked in that moment (user verification). */
async function passkey(
  c: Context<AppEnv>,
  response: Record<string, unknown>,
  purpose: string,
  sessionId?: string,
): Promise<Passkey | null> {
  const { core, services } = state(c)
  const cred = typeof response.id === 'string' ? core.credential(response.id) : null
  if (!cred) return null
  let challenge = ''
  try {
    const v = await verifyAuthenticationResponse({
      response: response as never,
      expectedChallenge: (ch) => {
        const ok = core.consumeChallenge('login', ch, sessionId, purpose)
        if (ok) challenge = ch
        return ok
      },
      expectedOrigin: services.env.PUBLIC_ORIGIN,
      expectedRPID: services.env.RP_ID,
      credential: {
        id: cred.credentialId,
        publicKey: cred.publicKey as never,
        counter: cred.counter,
        ...(cred.transports ? { transports: cred.transports } : {}),
      },
      requireUserVerification: true,
    })
    // read again after the wait: the passkey may have gone with a device removed meanwhile
    if (!v.verified || !core.passkeyPaired(cred.credentialId)) return null
    core.touchCredential(cred.credentialId, v.authenticationInfo.newCounter)
    return { credentialId: cred.credentialId, challenge }
  } catch {
    return null
  }
}

async function challengeFor(c: Context<AppEnv>, purpose: string, sessionId?: string, only: string[] = []) {
  const { core, services } = state(c)
  core.purge()
  const options = await generateAuthenticationOptions({
    rpID: services.env.RP_ID,
    userVerification: 'required',
    ...(only.length ? { allowCredentials: only.map((id) => ({ id })) } : {}),
  })
  core.putChallenge('login', options.challenge, sessionId, purpose)
  return options
}

// ---- 2. the owner, at the new Mac -------------------------------------------------------------------------------

newMacRoutes.post(R.newMacSignInOptions.path, rate('auth'), csrf, async (c) => {
  const { core, services } = state(c)
  const b = await body(c, R.newMacSignInOptions.req)
  if (!b) return c.json({ error: 'bad_request' }, 400)
  const r = newMac(core.db, b.id, b.pubkey)
  if (!r || stateOf(r, services.clock.now()) !== 'new') return c.json({ error: 'gone' }, 410)
  return c.json({ options: await challengeFor(c, `new-mac-ask:${r.id}`), name: r.name })
})

const SHOW_STATUS: Record<Exclude<ShowOutcome, 'ok'>, 409 | 410 | 429> = {
  gone: 410,
  other_asking: 409,
  no_device: 409,
  too_many: 429,
}

newMacRoutes.post(R.newMacSignIn.path, rate('auth'), csrf, async (c) => {
  const { core, services } = state(c)
  const b = await body(c, R.newMacSignIn.req)
  if (!b) return c.json({ error: 'bad_request' }, 400)
  if (!(await passkey(c, b.response, `new-mac-ask:${b.id}`))) return c.json({ error: 'passkey_failed' }, 403)
  const now = services.clock.now()
  const shown = showNewMac(core.db, {
    id: b.id,
    pubkey: b.pubkey,
    activeKeyId: core.activeKey()?.keyId ?? null,
    now,
    idleMs: sessionIdleMs(services.env),
  })
  if (shown !== 'ok') return c.json({ error: shown }, SHOW_STATUS[shown])
  services.log.info({}, 'a new Mac asks to take over')
  services.newMacChanged?.()
  tell(c, { template: 'new_mac' })
  return c.json({ ok: true })
})

/** A push that fails is logged and never blocks what it is about. */
function tell(c: Context<AppEnv>, intent: Parameters<ReturnType<typeof state>['services']['push']['notify']>[0]) {
  const { services } = state(c)
  void Promise.resolve()
    .then(() => services.push.notify(intent))
    .catch((e) => services.log.warn({ err: String(e) }, 'new-Mac alert not sent'))
}

// ---- 3. a connected device --------------------------------------------------------------------------------------

/** The Mac app's window, on the old Mac or any other: an agent can look at it and click in it, so it gets no words and no say. */
const isMacWindow = (c: Context<AppEnv>, d: DeviceRow) =>
  d.name === MAC_APP_NAME || (c.req.header('user-agent') ?? '').includes(' TalosDesktop/')

/** The device this session belongs to, while it is paired; read again after every wait. */
function deviceOf(c: Context<AppEnv>): { device: DeviceRow; sessionId: string } | null {
  const { core } = state(c)
  const s = sessionFor(state(c), c)
  const device = s?.deviceId && core.sessionExists(s.sessionId) ? core.device(s.deviceId) : null
  return s && device?.pinned && !device.revoked ? { device, sessionId: s.sessionId } : null
}

newMacRoutes.get(R.newMacStatus.path, session, (c) => {
  const { core, services } = state(c)
  const me = deviceOf(c)
  if (!me) return c.json({ error: 'device_not_pinned' }, 403)
  const r = askingNewMac(core.db, services.clock.now())
  const last = lastMove(core.db)
  // not in the window of the Mac it moved to: the person has just done it there
  const own = last && isMacWindow(c, me.device) && me.device.createdAt >= (last.answered_at as number)
  const m = own ? null : last
  const answer: NewMacStatusT = {
    asking: r && {
      id: r.id,
      name: r.name,
      asked_at: iso(r.asked_at as number),
      expires_at: iso(r.expires_at),
      ...(isMacWindow(c, me.device) ? {} : { pubkey: r.pubkey, words: newMacWords(r) }),
    },
    moved: m && {
      at: iso(m.answered_at as number),
      name: m.name,
      by: m.answered_by_name ?? '',
      here: m.answered_by === me.device.id,
    },
  }
  c.header('Cache-Control', 'no-store')
  return c.json(answer)
})

newMacRoutes.post(R.newMacAnswerOptions.path, rate('new_mac_answer'), session, smallBodyGuard(), csrf, async (c) => {
  const { core, services } = state(c)
  const b = await body(c, R.newMacAnswerOptions.req)
  const me = deviceOf(c)
  if (!b || !me) return c.json({ error: 'bad_request' }, 400)
  if (isMacWindow(c, me.device)) return c.json({ error: 'other_device' }, 403)
  if (askingNewMac(core.db, services.clock.now())?.id !== b.id) return c.json({ error: 'gone' }, 410)
  // a browser answers with the passkey it was paired with; the iPhone app has none of its own and takes one of the owner's
  const only = me.device.credentialId ? [me.device.credentialId] : core.pairedPasskeys()
  if (only.length === 0) return c.json({ error: 'no_passkey' }, 409)
  return c.json(await challengeFor(c, `new-mac-yes:${b.id}`, me.sessionId, only))
})

newMacRoutes.post(R.newMacAnswer.path, rate('new_mac_answer'), session, smallBodyGuard(), csrf, async (c) => {
  const { core, services } = state(c)
  const b = await body(c, R.newMacAnswer.req)
  const me = deviceOf(c)
  if (!b || !me) return c.json({ error: 'bad_request' }, 400)
  if (isMacWindow(c, me.device)) return c.json({ error: 'other_device' }, 403)
  const asked = askingNewMac(core.db, services.clock.now())
  if (asked?.id !== b.id) return c.json({ error: 'gone' }, 410)
  if (!b.yes) {
    if (!refuseNewMac(core.db, { id: b.id, device: me.device, now: services.clock.now() }))
      return c.json({ error: 'gone' }, 410)
    services.log.info({ device_id: me.device.id }, 'a new Mac was refused')
    services.newMacChanged?.()
    return c.json({ ok: true })
  }
  const key = await passkey(c, b.response, `new-mac-yes:${b.id}`, me.sessionId)
  if (!key || (me.device.credentialId && me.device.credentialId !== key.credentialId))
    return c.json({ error: 'passkey_failed' }, 403)
  const signed = await verifyDeviceProof(me.device.pubkeyJwk, {
    nonce: key.challenge,
    codeId: newMacProofId(asked.id, asked.pubkey),
    deviceId: me.device.id,
    sig: b.sig,
  })
  if (!signed) return c.json({ error: 'device_proof_invalid' }, 403)
  // Read again after the waits, with nothing between here and the swap: the device may have been removed or signed out, its passkey gone.
  const still = deviceOf(c)
  if (still?.device.credentialId !== me.device.credentialId || !core.passkeyPaired(key.credentialId))
    return c.json({ error: 'passkey_failed' }, 403)
  if (services.env.BRIDGE_PUBKEY_FORCE && services.env.BRIDGE_PUBKEY) return c.json({ error: 'gone' }, 410)
  const moved = core.acceptNewMac({ id: b.id, device: me.device, now: services.clock.now() })
  if (!moved) return c.json({ error: 'gone' }, 410)
  services.log.info({ key_id: moved.keyId, device_id: me.device.id }, 'a new Mac took over')
  services.onBridgeKeyRotated?.(moved.keyId, { moved: movedReason(core.db) }) // the old Mac's open connection ends now
  services.bus.revalidateApps() // so do its app's window and the pairings it had begun
  services.newMacChanged?.()
  tell(c, { template: 'agent_moved', except_device: me.device.id })
  for (const id of moved.windows)
    await services.bus.toBridge(mkFrame(services.clock, 'device.revoked', { device_id: id }), {
      durable: true,
      ttl_s: 7 * 24 * 3600,
    })
  return c.json({ ok: true })
})
