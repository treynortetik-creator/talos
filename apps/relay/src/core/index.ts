// Relay core (WP1): health, the two WebSocket upgrades, push subscriptions, media, the bridge's HTTP routes, security
// headers and the static web app. Auth comes from the contract (`../auth/contract.ts`), never from here.

import type { IncomingMessage } from 'node:http'
import { extname, resolve } from 'node:path'
import { upgradeWebSocket } from '@hono/node-server'
import {
  ActDeviceCert,
  APP_CSP_HEADER,
  ApnsRegistration,
  type ApnsStatusT,
  type AppCspT,
  ASK_FILES_FEATURE,
  appCsp,
  appPermissions,
  buildAppCsp,
  checkActCert,
  checkGrant,
  checkNativeAct,
  declaredFileType,
  decodeAppCspHeader,
  FILE_TYPE_HEADER,
  FILES_EDIT_FEATURE,
  FOLLOW_FEATURE,
  type Frame,
  fileTypeAllowed,
  HANDSFREE_FEATURE,
  injectFrameLinkScript,
  LOCKED_PAGE_CSP,
  MAX_FRAME_BYTES,
  MCP_SIGN_IN_FEATURE,
  MediaId,
  NATIVE_ACT_DEVICE_FEATURE,
  NativeActWire,
  NativeGrant,
  NativeGrantRevoke,
  type NativeGrantT,
  PAGE_CSP,
  PROBLEMS_FEATURE,
  PushSubscriptionJson,
  parseFrame,
  routes as protocolRoutes,
  READINESS_FEATURE,
  RELAY_DESCRIPTOR_PATH,
  RELAY_STORAGE_LOW,
  TERM_SHELL_FEATURE,
  TERM_TYPE_FEATURE,
  TERM_VIEW_FEATURE,
  ThreadId,
  verifyOwnerFrame,
  WIDGETS_FEATURE,
} from '@talos-app/protocol'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { compress } from 'hono/compress'
import type { WSContext } from 'hono/ws'
import { z } from 'zod'
import {
  getSession,
  guardWsUpgrade,
  noteDeviceUse,
  peekPairedSession,
  preflightBridgeHttp,
  rateLimit,
  requireCsrf,
  requireSession,
  type Session,
  sessionActive,
  takeRate,
  verifyBridgeHttp,
  verifyBridgeHttpHash,
} from '../auth/contract.ts'
import { authState } from '../auth/state.ts'
import { forwardedHeaders } from '../client-ip.ts'
import { phoneName, requestOrigin } from '../own-phone.ts'
import type { AppEnv, RelayServices } from '../services.ts'
import { RELEASE, VERSION } from '../version.ts'
import { aasaDocument } from './aasa.ts'
import { actDevice, putActDevice } from './act-device-store.ts'
import { bodyTimeout, idleBodyTimeout, lateRequest, limitBody, readBodyWithDeadline } from './body-guard.ts'
import { registerBugReports } from './bug-reports.ts'
import { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import { registerRelayFeature } from './features.ts'
import { registerFollowRoutes } from './follow-routes.ts'
import { httpLinkRoutes } from './http-link.ts'
import { type Conn, FrameRejected } from './hub.ts'
import { scrubError } from './log.ts'
import { macDownloadUrl } from './mac-download.ts'
import { cleanName, dispositionHeader, MEDIA_CSP, mediaHeaders, parseRange } from './media.ts'
import { pushEndpointAllowed } from './push.ts'
import { dropPushLast, dropPushLastIfTokenChanged, pushLast } from './push-last.ts'
import { relayDescriptor } from './relay-descriptor.ts'
import { type CoreRuntime, findRuntime, runtimeOf } from './runtime.ts'
import { registerShare, shareBytesSince } from './share.ts'
import { burnNonce, signedTsFresh } from './signed-nonce.ts'
import { isInlineMime, sniffMime } from './sniff.ts'
import { fileResponse, hasTag } from './static-files.ts'
import { frameGate, SMALL_BODY_BYTES, uploadGate } from './upload-gate.ts'
import { clientIp, DAY_MS, fileSha256 } from './util.ts'
import { onWidgetState } from './widgets.ts'

export const routes = new Hono<AppEnv>()

const MIB = 1024 * 1024
const asBody = (b: Uint8Array): BodyInit => b as unknown as BodyInit
/** An MCP app page is at most this big (spec M3.5). */
const APP_PAGE_MAX_BYTES = 8 * MIB
/** Spec M3.5, byte for byte. */
export const APP_PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), fullscreen=()'
const RESERVED = /^\/(api|hook|bridge|media|ws|healthz|p|s|oauth|\.well-known)(\/|$)/

/** The descriptor's body per relay instance, made at register(): the public route only reads it. */
const descriptors = new WeakMap<object, string>()

export function register(services: RelayServices): void {
  socketLog = services.log
  // built once, at start: the id is minted here, and a value the strict schema refuses (an over-long version) stops the
  // boot with its reason instead of answering 500 to every app later
  descriptors.set(services, JSON.stringify(relayDescriptor(services.db, services.env)))
  // The runtime is started by startRelay (index.ts) once every module has registered: its sweeps delete files, and a later
  // registration that throws must find them still there (the database goes back to its pre-migration snapshot).
  const hub = findRuntime(services)?.hub
  hub?.onBridgeGone(() => hub.browser.bridgeGone()) // the browser views end with the Mac too
  hub?.onBridgeGone(() => hub.ephemeral.threadLists.clear()) // the SDK threads' lists are the Mac's: gone with it, sent again by its next hello
  hub?.onBridgeGone(() => hub.ephemeral.replyOpen.reset())
  hub?.onBridgeGone(() => hub.term.bridgeGone()) // the terminal views end with the Mac; nothing waits for its next hello
  services.bus.onBridgeFrame('widget.state', (f) => onWidgetState(services, f)) // the last copy, for a phone while the Mac is away
  registerRelayFeature(PROBLEMS_FEATURE)
  registerBugReports(services) // the Mac's `consumed` for a report marks it filed
  registerShare(services) // share/1 is a relay feature (works with the Mac offline)
  registerRelayFeature(FILES_EDIT_FEATURE)
  registerRelayFeature(READINESS_FEATURE)
  registerRelayFeature(HANDSFREE_FEATURE)
  registerRelayFeature(FOLLOW_FEATURE) // takes the Mac's `follow.state` for the Lock Screen box (core/follow.ts)
  registerRelayFeature(MCP_SIGN_IN_FEATURE)
  registerRelayFeature(WIDGETS_FEATURE) // the Mac's `widget.state` and the app's `widget.request`
  registerRelayFeature(ASK_FILES_FEATURE) // a card.resolve with `attachments` passes this relay's strict schema
  registerRelayFeature(TERM_VIEW_FEATURE) // the terminal view's stream (core/term.ts); the Mac lists the same name when it can show a pane
  registerRelayFeature(TERM_TYPE_FEATURE) // typing into a pane (piece 2): the Mac lists it too, or a type open is `unsupported`
  registerRelayFeature(TERM_SHELL_FEATURE) // a shell on the Mac app (piece 3): the Mac lists it too, or a shell open is `unsupported`
}

const rt = (c: Context<AppEnv>): CoreRuntime => runtimeOf(c.get('services'))

// ---- security headers (every response) --------------------------------------------------------------------------

routes.use('*', async (c, next) => {
  await next()
  const h = c.res.headers
  const set = (k: string, v: string) => {
    if (!h.has(k)) h.set(k, v)
  }
  set('Strict-Transport-Security', 'max-age=63072000')
  set('X-Content-Type-Options', 'nosniff')
  set('Referrer-Policy', 'no-referrer')
  set('Permissions-Policy', appPermissions('/'))
  set('Cross-Origin-Opener-Policy', 'same-origin')
  set('Cross-Origin-Resource-Policy', 'same-origin')
  if ((h.get('content-type') ?? '').includes('text/html')) set('Content-Security-Policy', appCsp(requestOrigin(c)))
})

// Media responses without their own policy, including 401 and 404, get the sandbox CSP.
routes.use('/media/*', async (c, next) => {
  await next()
  if (!c.res.headers.has('Content-Security-Policy')) c.res.headers.set('Content-Security-Policy', MEDIA_CSP)
})

// ---- health -----------------------------------------------------------------------------------------------------

// `session_wait`: the once-per-wait push watcher (core/session-wait.ts) is running, so a deploy can be checked without the
// relay's logs. Two fixed times and a boolean: nothing about any thread, wait or person.
routes.get('/healthz', (c) => {
  const sw = findRuntime(c.get('services'))?.sessionWait.health()
  return c.json({
    ok: true as const,
    version: VERSION,
    ...(RELEASE ? { release: RELEASE } : {}),
    ...(sw ? { session_wait: sw } : {}),
  })
})

// ---- Apple App Site Association (IOS-SPEC WP-I6) ----------------------------------------------------------------
// webcredentials only, from APNS_TEAM_ID + APNS_BUNDLE_ID. Without both it is a plain 404 (JSON, never the app shell).
// Apple's CDN wants a direct 200 over https with no redirect; the body is tiny and carries no secret.
routes.get('/.well-known/apple-app-site-association', (c) => {
  const doc = aasaDocument(c.get('services').env)
  if (!doc) return c.json({ error: 'not_found' }, 404)
  return c.body(JSON.stringify(doc), 200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=300',
  })
})

// ---- relay descriptor (BYOR) ---------------------------------------------------------------------------------------
// Public, no auth, no CORS: the app reads it natively. min_app is not a security check (a hostile relay can lie).
routes.get(RELAY_DESCRIPTOR_PATH, (c) => {
  const body = descriptors.get(c.get('services'))
  if (body === undefined) return c.json({ error: 'not_found' }, 404) // never registered: not this relay's route
  return c.body(body, 200, {
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=60',
  })
})

// ---- the Mac app's download ------------------------------------------------------------------------------------------
// Public: the invite page's button, pressed before there is any account. Reads nothing of the request.
routes.get(protocolRoutes.macDownload.path, async (c) => {
  c.header('Cache-Control', 'no-store')
  return c.redirect(await macDownloadUrl(), 302)
})

// ---- bridge attest (BYOR phase 4) -----------------------------------------------------------------------------------------
// Public and cache-free: the phone asks before it has a session (pairing) or with one (a reconnect). No csrf: a native call
// sends no Origin, and the route changes no state. Order: this address's bucket, the body's shape (400), a Mac that is there
// and lists attest/1 (503), then the relay-wide bucket, so a stranger's refused calls spend nothing of what the owner's phones
// share. The cookie is only LOOKED AT (peekPairedSession): no refresh, no Set-Cookie, no stamp, no failure count.
const NO_STORE = { 'Cache-Control': 'no-store' } as const
routes.post(
  '/api/bridge/attest',
  limitBody(() => 1024),
  bodyTimeout(),
  async (c) => {
    const { attest } = rt(c)
    const limited = (retryAfterS: number) =>
      c.json({ error: 'rate_limited' }, 429, { ...NO_STORE, 'Retry-After': String(retryAfterS) })
    const addr = attest.limits.address(ipOf(c))
    if (!addr.ok) return limited(addr.retryAfterS)
    const raw: unknown = await c.req.json().catch(() => null)
    if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408, NO_STORE)
    const body = protocolRoutes.bridgeAttest.req.safeParse(raw)
    if (!body.success) return c.json({ error: 'bad_request' }, 400, NO_STORE)
    const no = attest.unavailable()
    if (no) return c.json({ error: no }, 503, NO_STORE)
    const wide = attest.limits.wide(peekPairedSession(c))
    if (!wide.ok) return limited(wide.retryAfterS)
    const res = await attest.ask(body.data.nonce)
    if (!res.ok) return c.json({ error: res.error }, res.status, NO_STORE)
    return c.json(res.answer, 200, NO_STORE)
  },
)

// ---- WebSockets -------------------------------------------------------------------------------------------------

function connOf(ws: WSContext): Conn {
  return {
    send: (t, compress = false) => {
      if (ws.readyState === 1) ws.send(t, { compress })
    },
    bufferedAmount: () => (ws.raw as { bufferedAmount?: number } | undefined)?.bufferedAmount ?? 0,
    close: (code, reason) => ws.close(code, reason),
    terminate: () => (ws.raw as { terminate?: () => void } | undefined)?.terminate?.() ?? ws.close(1011),
  }
}

export function ipOf(c: Context<AppEnv>): string {
  const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming
  const { TRUST_PROXY_HOPS: hops, IGNORE_X_REAL_IP: ignore } = c.get('services').env
  const headers = forwardedHeaders((n) => c.req.header(n), c.get('services').env)
  return clientIp(headers, incoming?.socket?.remoteAddress, phoneName(c) ? 1 : hops, !!phoneName(c) || ignore)
}

const wsSessions = new WeakMap<Request, Session>()

// A throw inside a socket handler goes to the relay's logger (scrubbed), never to the library's own raw print.
let socketLog: RelayServices['log'] | null = null
const wsOptions = {
  onError: (e: unknown) => {
    if (socketLog) socketLog.error({ err: e }, 'socket handler threw')
    else console.error(scrubError(e))
  },
}

routes.get(
  '/ws',
  rateLimit('ws'),
  async (c, next) => {
    const guard = await guardWsUpgrade(c)
    if (guard instanceof Response) return guard
    wsSessions.set(c.req.raw, guard)
    await next()
  },
  upgradeWebSocket((c) => {
    const session = wsSessions.get(c.req.raw) ?? getSession(c as unknown as Context<AppEnv>)
    const hub = rt(c as unknown as Context<AppEnv>).hub
    const ip = ipOf(c as unknown as Context<AppEnv>)
    const log = (c as unknown as Context<AppEnv>).get('services').log
    let opened = Date.now()
    let handle: ReturnType<typeof hub.attachApp> | null = null
    return {
      onOpen: (_e, ws) => {
        opened = Date.now()
        handle = hub.attachApp(connOf(ws), { session: session ?? null, ip })
      },
      onMessage: (e) =>
        handle?.onMessage(typeof e.data === 'string' ? e.data : Buffer.from(e.data as ArrayBuffer).toString('utf8')),
      onClose: (evt) => {
        log.info({ role: 'app', close_code: evt.code, open_ms: Date.now() - opened }, 'socket closed')
        handle?.onClose()
      },
    }
  }, wsOptions),
)

routes.route('/', httpLinkRoutes(ipOf)) // the same connection over plain HTTPS, for a network that blocks WebSockets

routes.get(
  '/bridge',
  rateLimit('bridge_ws'),
  upgradeWebSocket((c) => {
    const cc = c as unknown as Context<AppEnv>
    const hub = rt(cc).hub
    const ip = ipOf(cc)
    const relayHost = new URL(cc.get('services').env.PUBLIC_ORIGIN).host
    const log = cc.get('services').log
    let opened = Date.now()
    let handle: ReturnType<typeof hub.attachBridge> | null = null
    return {
      onOpen: (_e, ws) => {
        opened = Date.now()
        handle = hub.attachBridge(connOf(ws), { ip, relayHost })
      },
      onMessage: (e) =>
        handle?.onMessage(typeof e.data === 'string' ? e.data : Buffer.from(e.data as ArrayBuffer).toString('utf8')),
      onClose: (evt) => {
        log.info({ role: 'bridge', close_code: evt.code, open_ms: Date.now() - opened }, 'socket closed')
        handle?.onClose()
      },
    }
  }, wsOptions),
)

// ---- push -------------------------------------------------------------------------------------------------------

routes.post('/api/push/subscribe', requireSession, requireCsrf, async (c) => {
  const body = PushSubscriptionJson.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'bad_request' }, 400)
  // The relay will POST to this URL on every notification: only a public https host (a real push service) is kept.
  if (!pushEndpointAllowed(body.data.endpoint)) return c.json({ error: 'bad_request' }, 400)
  // The body took time to arrive; the session and device are checked again now, in the same step as the write.
  const session = getSession(c)
  if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401)
  if (!rt(c).store.putSub({ endpoint: body.data.endpoint, keys: body.data.keys }, session?.deviceId ?? null))
    return c.json({ error: 'unauthorized' }, 401)
  return c.body(null, 204)
})

routes.delete('/api/push/subscribe', requireSession, requireCsrf, async (c) => {
  const body = protocolRoutes.pushUnsubscribe.req.safeParse(await c.req.json().catch(() => null))
  if (!body.success) return c.json({ error: 'bad_request' }, 400)
  rt(c).store.deleteSub(body.data.endpoint)
  return c.body(null, 204)
})

// ---- native push (APNs, WP-I5) ----------------------------------------------------------------------------------

routes.get('/api/push/apns', requireSession, async (c) => {
  const deviceId = getSession(c)?.deviceId
  const registered = deviceId ? rt(c).store.hasPushDevice(deviceId) : false
  // How the last message push to this phone left (Settings: "Why was that push plain?"). Absent before the first one.
  const last = deviceId && registered ? pushLast(rt(c).store.db, deviceId) : null
  const body: ApnsStatusT = {
    accepts_mark: true,
    configured: rt(c).push.apnsConfigured,
    registered,
    ...(last
      ? {
          last: {
            rich: last.rich,
            ...(last.reason ? { reason: last.reason } : {}),
            ...(last.id ? { id: last.id } : {}),
            at: new Date(last.at).toISOString(),
          },
        }
      : {}),
  }
  return c.json(body)
})

/** What a notification's opaque thread reference means. Signed-in sessions only; Apple only ever saw the reference. */
routes.get('/api/push/ref/:ref', requireSession, async (c) => {
  const ref = c.req.param('ref')
  if (!/^r_[A-Za-z0-9_-]{16}$/.test(ref)) return c.json({ error: 'bad_request' }, 400)
  const thread = rt(c).store.threadForPushRef(ref)
  return thread ? c.json({ thread_id: thread }) : c.json({ error: 'not_found' }, 404)
})

/**
 * The reverse of the route above: the opaque reference an iPhone notification uses for a thread. The app needs it to clear
 * a named thread's delivered notifications once it is read, and to keep a banner quiet while the thread is on screen,
 * because Apple's payload never carries the thread id (`forApple`). Minted on first ask (stable and idempotent, so the first
 * push cannot race the lookup); only a thread that exists gets one, so a session cannot fill the table.
 */
routes.get('/api/push/thread-ref/:thread', requireSession, async (c) => {
  const parsed = ThreadId.safeParse(c.req.param('thread'))
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400)
  const known = (c.get('services').agentConfig()?.threads ?? DEFAULT_AGENT_CONFIG.threads).some(
    (t) => t.id === parsed.data,
  )
  if (!known) return c.json({ error: 'not_found' }, 404)
  return c.json({ ref: rt(c).store.pushRef(parsed.data) })
})

routes.post('/api/push/apns', requireSession, requireCsrf, rateLimit('push_apns'), async (c) => {
  const raw: unknown = await c.req.json().catch(() => null)
  const parsed = ApnsRegistration.safeParse(raw)
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400)
  const reg = parsed.data
  const services = c.get('services')
  const { store } = rt(c)
  const session = getSession(c)
  if (!session?.deviceId || session.deviceId !== reg.device_id) return c.json({ error: 'wrong_device' }, 403)
  // Signed with the device key the Mac pinned. The RAW object is verified (zod defaults must not touch what was signed).
  const row = services.db
    .prepare('select pubkey_jwk from auth_devices where id = ? and pinned = 1 and revoked = 0')
    .get(reg.device_id) as { pubkey_jwk: string } | undefined
  let jwk: unknown = null
  try {
    jwk = row ? JSON.parse(row.pubkey_jwk) : null
  } catch {
    jwk = null
  }
  const jwkOk = jwk !== null && typeof jwk === 'object'
  if (!row || !jwkOk || !(await verifyOwnerFrame(raw as Record<string, unknown>, jwk as never)))
    return c.json({ error: 'bad_signature' }, 401)
  if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401) // a sign-out landed while the body and signature were pending
  const now = services.clock.now()
  // Fresh in both directions: a stale capture and a phone clock that is minutes off both fail, with a reason the app can show.
  if (!signedTsFresh(reg.ts, now)) return c.json({ error: 'stale' }, 400)
  if (!burnNonce(services.db, `${reg.device_id}:${reg.nonce}`, now)) return c.json({ error: 'replay' }, 409)
  if (reg.op === 'unregister') {
    store.deletePushDeviceByDevice(reg.device_id)
    dropPushLast(services.db, reg.device_id)
    return c.body(null, 204)
  }
  if (!rt(c).push.apnsConfigured) return c.json({ error: 'not_configured' }, 409)
  if (reg.token && reg.env) {
    dropPushLastIfTokenChanged(services.db, reg.device_id, reg.token)
    store.putPushDevice({
      deviceId: reg.device_id,
      token: reg.token,
      env: reg.env,
      ...(reg.mark ? { mark: reg.mark } : {}),
    })
  }
  return c.body(null, 204)
})

registerFollowRoutes(routes)

/** Does the relay hold a current grant for this session's phone, and until when? Never the keys. */
routes.get('/api/push/grant', requireSession, async (c) => {
  const session = getSession(c)
  const g = session?.deviceId ? rt(c).store.nativeGrant(session.deviceId) : null
  return c.json(g ? { registered: true, exp: new Date(g.exp).toISOString() } : { registered: false })
})

/**
 * A phone's rich-notification grant (docs/IOS-PUSH.md "Message text and quick actions"): the device key signs two public keys
 * the phone made. Same checks as the token registration above (this session's own pinned device, fresh, single use), then
 * the relay keeps the grant exactly as received. `native.grant.revoke` takes it away again.
 */
routes.post('/api/push/grant', requireSession, requireCsrf, rateLimit('push_apns'), async (c) => {
  const raw: unknown = await c.req.json().catch(() => null)
  const revoke = NativeGrantRevoke.safeParse(raw)
  const parsedGrant = revoke.success ? null : NativeGrant.safeParse(raw)
  if (!revoke.success && !parsedGrant?.success) return c.json({ error: 'bad_request' }, 400)
  const deviceId = revoke.success ? revoke.data.device_id : (parsedGrant as { data: NativeGrantT }).data.device_id
  const stamp = revoke.success ? revoke.data.ts : (parsedGrant as { data: NativeGrantT }).data.ts
  const nonceValue = revoke.success ? revoke.data.nonce : (parsedGrant as { data: NativeGrantT }).data.nonce
  const services = c.get('services')
  const { store } = rt(c)
  const session = getSession(c)
  if (!session?.deviceId || session.deviceId !== deviceId) return c.json({ error: 'wrong_device' }, 403)
  const row = services.db
    .prepare('select pubkey_jwk from auth_devices where id = ? and pinned = 1 and revoked = 0')
    .get(deviceId) as { pubkey_jwk: string } | undefined
  let jwk: unknown = null
  try {
    jwk = row ? JSON.parse(row.pubkey_jwk) : null
  } catch {
    jwk = null
  }
  if (!row || jwk === null || typeof jwk !== 'object') return c.json({ error: 'bad_signature' }, 401)
  if (revoke.success) {
    if (!(await verifyOwnerFrame(raw as Record<string, unknown>, jwk as never)))
      return c.json({ error: 'bad_signature' }, 401)
  } else {
    const g = await checkGrant(raw, jwk as never, services.clock.now())
    if (!g.ok) return c.json({ error: g.reason }, g.reason === 'bad_signature' ? 401 : 400)
  }
  if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401) // a sign-out landed while the body and signature were pending
  // read after the signature check: another request may have pruned the nonces meanwhile, by a later time than one read before
  const now = services.clock.now()
  if (!signedTsFresh(stamp, now)) return c.json({ error: 'stale' }, 400)
  if (!burnNonce(services.db, `${deviceId}:${nonceValue}`, now)) return c.json({ error: 'replay' }, 409)
  if (revoke.success) {
    store.deleteNativeGrant(deviceId)
    return c.body(null, 204)
  }
  const g = (parsedGrant as { data: NativeGrantT }).data
  store.putNativeGrant({
    deviceId,
    encPub: g.enc_pub,
    actPub: g.act_pub,
    grantJson: JSON.stringify(raw),
    exp: Date.parse(g.exp),
  })
  return c.body(null, 204)
})

/** Does the relay hold this phone's act-device certificate (which one: its signature), and can the Mac check one? */
routes.get('/api/push/act-device', requireSession, async (c) => {
  const session = getSession(c)
  const { store, hub } = rt(c)
  const held = session?.deviceId ? actDevice(store, session.deviceId) : null
  return c.json({
    registered: held !== null,
    ...(held ? { act_pub: held.actPub, cert_osig: ActDeviceCert.parse(JSON.parse(held.certJson)).osig } : {}),
    bridge: hub.bridgeFeatures.has(NATIVE_ACT_DEVICE_FEATURE),
  })
})

/**
 * Takes a phone's act-device certificate: the session's own pinned device, signed by its device key, fresh and used once.
 * It is kept as received and never expires; revoking the device is the off switch.
 */
routes.post('/api/push/act-device', requireSession, requireCsrf, rateLimit('push_apns'), async (c) => {
  const raw: unknown = await c.req.json().catch(() => null)
  const parsed = ActDeviceCert.safeParse(raw)
  if (!parsed.success) return c.json({ error: 'bad_request' }, 400)
  const cert = parsed.data
  const services = c.get('services')
  const session = getSession(c)
  if (!session?.deviceId || session.deviceId !== cert.device_id) return c.json({ error: 'wrong_device' }, 403)
  const row = services.db
    .prepare('select pubkey_jwk from auth_devices where id = ? and pinned = 1 and revoked = 0')
    .get(cert.device_id) as { pubkey_jwk: string } | undefined
  let jwk: unknown = null
  try {
    jwk = row ? JSON.parse(row.pubkey_jwk) : null
  } catch {
    jwk = null
  }
  if (jwk === null || typeof jwk !== 'object' || !(await checkActCert(raw, jwk as never)).ok)
    return c.json({ error: 'bad_signature' }, 401)
  if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401) // a sign-out landed while the body and signature were pending
  const now = services.clock.now()
  if (!signedTsFresh(cert.ts, now)) return c.json({ error: 'stale' }, 400)
  if (!burnNonce(services.db, `${cert.device_id}:${cert.nonce}`, now)) return c.json({ error: 'replay' }, 409)
  putActDevice(rt(c).store, cert.device_id, cert.act_pub, JSON.stringify(raw), now)
  return c.body(null, 204)
})

/**
 * Reply or Approve from a notification button. The phone's background process posts here with no cookie: the credential is
 * the signature chain itself (device key -> grant -> action key), checked here and again by the Mac. Order: size and
 * rate first, then who (a pinned, un-revoked device whose current grant this is), then the chain, then the same rules the
 * socket path applies (Hub.acceptNativeAct). A retry of the same bytes is answered "done"; nothing is ever answered "done"
 * that was not queued for the Mac.
 */
routes.post(
  '/api/native/act',
  rateLimit('native_act'),
  limitBody(() => 16 * 1024),
  bodyTimeout(),
  async (c) => {
    const services = c.get('services')
    const raw: unknown = await c.req.json().catch(() => null)
    if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
    const wire = NativeActWire.safeParse(raw)
    // Nothing here has been proven yet, so a missing, unparseable or wrong-shaped frame is "not signed", the same answer an
    // anonymous caller gets on every other route (401). It must not describe what the route expects. A frame that is
    // well-formed and really signed but wrong inside (bad_body, scope, ...) still gets its own 400/403 below.
    if (!wire.success) return c.json({ error: 'bad_signature' }, 401)
    const f = wire.data
    const dev = services.db
      .prepare('select pubkey_jwk from auth_devices where id = ? and pinned = 1 and revoked = 0')
      .get(f.device_id) as { pubkey_jwk: string } | undefined
    let jwk: unknown = null
    try {
      jwk = dev ? JSON.parse(dev.pubkey_jwk) : null
    } catch {
      jwk = null
    }
    // An unknown, un-pinned or revoked device answers exactly like a bad signature, so a caller cannot probe which device
    // ids exist.
    if (!dev || jwk === null || typeof jwk !== 'object') return c.json({ error: 'bad_signature' }, 401)
    const { store } = rt(c)
    // Only the grant this relay holds right now. A replaced, revoked, signed-out or expired grant is dead here at once,
    // even though the Mac would still accept its signature until it expires.
    const held = store.nativeGrant(f.device_id)
    // Same answer as a bad signature, so an unsigned caller cannot tell a trusted device id from any other. The phone treats
    // both codes alike ("open Talos to renew").
    if (!held || held.grantJson !== f.grant) return c.json({ error: 'bad_signature' }, 401)
    // A tap signed by the act-device key carries its certificate, and it too must be the one held here.
    if (f.cert !== undefined && actDevice(store, f.device_id)?.certJson !== f.cert)
      return c.json({ error: 'bad_signature' }, 401)
    const check = await checkNativeAct(raw, jwk as never, services.clock.now())
    if (!check.ok) {
      const code = check.reason
      const status =
        code === 'bad_signature' || code === 'bad_act_signature'
          ? 401
          : code === 'scope' || code === 'expired'
            ? 403
            : 400
      return c.json({ error: code }, status)
    }
    // The signature chain checked out: this phone's owner just acted from a notification. That is real use, whatever the
    // action's own rules say next (a refused reply was still someone at the phone).
    noteDeviceUse(f.device_id)
    let out: ReturnType<CoreRuntime['hub']['acceptNativeAct']>
    try {
      out = rt(c).hub.acceptNativeAct(check, raw as Record<string, unknown>)
    } catch {
      return c.json({ error: 'server_error' }, 500)
    }
    if (!out.ok) return c.json({ error: out.code, message: out.message }, out.status)
    return c.json({ ok: true, duplicate: out.duplicate })
  },
)

routes.post('/api/push/test', requireSession, requireCsrf, async (c) => {
  const via = c.req.query('via')
  if (via === 'web') {
    const body = protocolRoutes.pushTest.req.safeParse(await c.req.json().catch(() => null))
    if (!body.success || !body.data.endpoint) return c.json({ error: 'bad_request' }, 400)
    if (!sessionActive(getSession(c))) return c.json({ error: 'unauthorized' }, 401)
    const result = await rt(c).push.sendNotificationTest(body.data.endpoint)
    return c.json({ accepted: result.ok > 0 })
  }
  // Older browsers and the iPhone app expect a status code. Count only the transport they asked about.
  const res = await rt(c).push.sendNotificationTest()
  const sent = via === 'apns' ? res.native.sent : res.sent - res.native.sent
  const ok = via === 'apns' ? res.native.ok : res.ok - res.native.ok
  if (sent === 0) return c.json({ error: 'no_device' }, 409)
  if (ok === 0) return c.json({ error: 'push_failed' }, 502)
  return c.body(null, 204)
})

// ---- media (owner) ----------------------------------------------------------------------------------------------

function maxMediaBytes(c: Context<AppEnv>): number {
  return c.get('services').env.MEDIA_MAX_MB * MIB
}

// /api/media authenticates (session + CSRF) before it reads a byte, so a slow phone upload may use an idle timeout.
// 45 s: the phone waits 30 s for a byte (apps/web composerStore UPLOAD_STALL_MS) before it gives up, so the relay must wait longer.
const mediaBodyGuard = [limitBody(maxMediaBytes), idleBodyTimeout(45_000)] as const
// Fixed deadlines for the bridge. The media one covers the Mac's full-size file deadline (115 s at 50 MB).
const bridgeMediaBodyGuard = [limitBody(maxMediaBytes), bodyTimeout(120_000)] as const
const frameBodyGuard = [limitBody(() => MAX_FRAME_BYTES), bodyTimeout()] as const

/**
 * When an upload over the daily budget would fit: the owner's own uploads in the last 24 h (share uploads have their own
 * budget and are not counted), oldest first, leave the window until enough room is free. Undefined when it never fits.
 */
function dailyRetryAfterS(db: RelayServices['db'], now: number, used: number, incoming: number, cap: number) {
  if (incoming > cap) return undefined
  const rows = db
    .prepare(
      `select created_at at, size from core_media m where origin = 'app' and created_at > ?
         and not exists (select 1 from core_share_uploads s where s.media_id = m.media_id) order by created_at`,
    )
    .all(now - DAY_MS) as Array<{ at: number; size: number }>
  let left = used
  for (const row of rows) {
    left -= row.size
    if (left + incoming <= cap) return Math.max(60, Math.ceil((row.at + DAY_MS - now) / 1000))
  }
  return undefined
}

// The hourly media token is taken only once an upload passed every other check, so a refused one (too big, the wrong
// type, over the daily budget) never spends it (bug hunt R14).
routes.post('/api/media', ...mediaBodyGuard, requireSession, requireCsrf, async (c) => {
  const max = maxMediaBytes(c)
  const declared = Number(c.req.header('content-length') ?? 0)
  if (declared > max) return c.json({ error: 'too_large' }, 413)
  // The real type of a text file (its Content-Type was hidden as octet-stream). Refused before the body is read.
  const declaredType = declaredFileType(c.req.header(FILE_TYPE_HEADER))
  if (declaredType !== null && !fileTypeAllowed(declaredType)) return c.json({ error: 'file_type_not_allowed' }, 415)
  const read = await readBodyWithDeadline(c, max)
  if (!read.ok)
    return read.why === 'timeout' ? c.json({ error: 'request_timeout' }, 408) : c.json({ error: 'too_large' }, 413)
  const bytes = read.body
  if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408) // the client was told it failed; save nothing
  // A refusal after the body was read spends no hourly token, but has its own bound (`media_refused`): each one cost a read.
  const refused = (body: Record<string, string>, status: 400 | 429 | 507, retryAfterS?: number) => {
    const bound = takeRate(c, 'media_refused')
    if (!bound.ok) {
      c.header('Retry-After', String(bound.retryAfterS))
      return c.json({ error: 'rate_limited' }, 429)
    }
    if (retryAfterS !== undefined) c.header('Retry-After', String(retryAfterS))
    return c.json(body, status)
  }
  if (bytes.length === 0) return refused({ error: 'bad_request' }, 400)
  if (bytes.length > max) return c.json({ error: 'too_large' }, 413)
  const r = rt(c)
  const id = c.req.header('x-talos-upload-id')
  if (id !== undefined && !MediaId.safeParse(id).success) return refused({ error: 'bad_request' }, 400)
  const claimed = c.req.header('x-talos-sha256')
  const sha = fileSha256(bytes)
  if (claimed && claimed.toLowerCase() !== sha) return refused({ error: 'sha256 mismatch' }, 400)
  const now = c.get('services').clock.now()
  // A lost reply can cause a second POST. Never replace an existing file or charge twice for it.
  const name = decodeName(c.req.header('x-talos-name'))
  const prior = id && r.store.getMediaRow(id)
  if (prior) {
    if (prior.origin !== 'app' || prior.sha256 !== sha || prior.name !== cleanName(name) || prior.duration_ms !== null)
      return refused({ error: 'bad_request' }, 400)
    if (!prior.evicted) {
      const { media_id, mime, kind, size } = prior
      return c.json({ media_id, mime, kind, size, name: prior.name, sha256: sha, role: 'attachment' })
    }
  }
  // Share uploads have their own daily budget (core/share.ts) and do not count against the owner's daily budget (MEDIA_DAILY_MAX_MB, 200 by default).
  // Its own word, so the app does not call the hourly limit "daily" or the other way round, and both say when to retry.
  const cap = c.get('services').env.MEDIA_DAILY_MAX_MB * MIB
  const used = r.store.uploadedBytesSince(now - DAY_MS) - shareBytesSince(r.store.db, now - DAY_MS)
  if (used + bytes.length > cap)
    return refused({ error: 'daily_limit' }, 429, dailyRetryAfterS(r.store.db, now, used, bytes.length, cap))
  if (!r.media.roomFor(bytes.length)) return refused(RELAY_STORAGE_LOW, 507)
  const hourly = takeRate(c, 'media')
  if (!hourly.ok) {
    c.header('Retry-After', String(hourly.retryAfterS))
    return c.json({ error: 'rate_limited' }, 429)
  }
  const dur = Number(c.req.header('x-talos-duration-ms'))
  const { ref } = r.media.save({
    bytes,
    claimedMime: c.req.header('content-type') ?? '',
    declaredType,
    name,
    ...(id ? { id } : {}),
    durationMs: Number.isFinite(dur) && dur > 0 ? Math.trunc(dur) : undefined,
    origin: 'app',
  })
  return c.json(ref)
})

function decodeName(raw: string | undefined): string {
  if (!raw) return 'upload'
  try {
    return cleanName(decodeURIComponent(raw))
  } catch {
    return cleanName(raw)
  }
}

routes.get('/media/:id', requireSession, (c) => {
  const id = c.req.param('id')
  if (!MediaId.safeParse(id).success) return c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' })
  const r = rt(c)
  const row = r.store.getMediaRow(id)
  if (!row) return c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' })
  const base = mediaHeaders({
    'Content-Type': row.mime,
    'Content-Disposition': dispositionHeader(isInlineMime(row.mime) ? 'inline' : 'attachment', row.name),
    'Accept-Ranges': 'bytes',
    ETag: `"${row.sha256}"`,
    'Cache-Control': 'private, max-age=3600',
  })
  // The device's own copy is these bytes: nothing is read or sent. A removed file is still a 410 below, and HEAD still checks the file.
  if (
    !row.evicted &&
    c.req.method === 'GET' &&
    !c.req.header('range') &&
    hasTag(c.req.header('if-none-match'), base.ETag)
  )
    return new Response(null, { status: 304, headers: base })
  const size = row.size
  // A stale `If-Range` validator (RFC 9110 13.1.5) means the saved prefix belongs to other bytes: send everything.
  const ifRange = c.req.header('if-range')?.trim()
  const range = ifRange && ifRange !== base.ETag ? null : parseRange(c.req.header('range'), size)
  const head = c.req.method === 'HEAD' || range === 'unsatisfiable'
  const data = row.evicted ? null : r.media.read(id, head, !!range)
  // Past the buffer window the bytes live on the Mac; the app asks for them with `media.fetch` and waits for `media.ready`.
  if (!data) return c.json({ error: 'gone', rehydrate: true }, 410, mediaHeaders({}))
  const bytes = data.bytes
  if (range === 'unsatisfiable')
    return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } })
  if (range) {
    return new Response(bytes && asBody(bytes.subarray(range.start, range.end + 1)), {
      status: 206,
      headers: {
        ...base,
        'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
        'Content-Length': String(range.end - range.start + 1),
      },
    })
  }
  return new Response(bytes && asBody(bytes), { status: 200, headers: { ...base, 'Content-Length': String(size) } })
})

// HTML attachments (agent-made pages) run script, but in an opaque origin: no cookies, no same-origin access (5.4).
routes.get('/media/:id/page', requireSession, (c) => {
  const id = c.req.param('id')
  if (!MediaId.safeParse(id).success) return c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' })
  const r = rt(c)
  const row = r.store.getMediaRow(id)
  // An MCP app page is only ever served by /media/:id/app, under the policy its approval pinned. This route's policy
  // allows any inline script, so serving an app page here would void the approval.
  if (row?.mime !== 'text/html' || row.app_csp)
    return c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' })
  // An app page whose stored policy will not open or parse is still an app page: it fails closed to a policy with no
  // script at all, never to PAGE_CSP's inline script (R1-4).
  if (row.app_csp_bad) c.get('services').log.warn({ media_id: id }, 'app page policy unreadable: served with no script')
  const data = row.evicted ? null : r.media.read(id)
  if (!data) return c.json({ error: 'gone', rehydrate: true }, 410, mediaHeaders({}))
  return new Response(asBody(row.app_csp_bad ? data.bytes : injectFrameLinkScript(data.bytes)), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': row.app_csp_bad ? LOCKED_PAGE_CSP : PAGE_CSP,
      // As /media/:id/app: the web card's Open in new tab loads this page top-level, outside the app's frame policy.
      'Permissions-Policy': APP_PERMISSIONS_POLICY,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-store',
    },
  })
})

// An MCP app view's page (spec M3.5). Hostile by default: an opaque origin (`sandbox` without allow-same-origin), script
// only by the hashes the owner approved, no network except the approved domains, no powerful features. 404 unless the
// bridge uploaded it as an app page (text/html AND an approved CSP); 410 + rehydrate like /page.
routes.get('/media/:id/app', requireSession, (c) => {
  const id = c.req.param('id')
  if (!MediaId.safeParse(id).success) return c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' })
  const r = rt(c)
  const row = r.store.getMediaRow(id)
  if (row?.mime !== 'text/html' || !row.app_csp)
    return c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' })
  let policy: string
  try {
    policy = buildAppCsp(row.app_csp)
  } catch {
    return c.json({ error: 'not_found' }, 404, { 'Cache-Control': 'no-store' }) // fail closed: a policy that will not build is no policy
  }
  const data = row.evicted ? null : r.media.read(id)
  if (!data) return c.json({ error: 'gone', rehydrate: true }, 410, mediaHeaders({}))
  return new Response(asBody(data.bytes), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `sandbox allow-scripts; ${policy}`,
      'Permissions-Policy': APP_PERMISSIONS_POLICY,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'private, no-store',
    },
  })
})

// ---- bridge HTTP (Authorization: TalosBridge ...) ----------------------------------------------------------------

type Authed = { keyId: string; body: Uint8Array }

export async function bridgeAuth(c: Context<AppEnv>, maxBytes: number): Promise<Authed | Response> {
  // Header first: a caller who names no trusted key, or a stale time, is turned away before one body byte is read.
  const pre = preflightBridgeHttp(c)
  if (!pre.ok) return c.json({ error: 'unauthorized' }, 401)
  const declaredHeader = c.req.header('content-length')
  const declared = declaredHeader === undefined ? undefined : Number(declaredHeader)
  // Only a method that carries a body has anything to hold. A GET reads nothing, so it never waits on the gate.
  const hasBody = c.req.method !== 'GET' && c.req.method !== 'HEAD'
  // Every public Mac version signs and sends the hash for media and pages. Frame posts can omit the header.
  const claimed = c.req.header('x-talos-sha256')?.trim().toLowerCase()
  let provenHash: string | null = null
  let provenKey = ''
  if (hasBody && claimed && /^[0-9a-f]{64}$/.test(claimed)) {
    const early = verifyBridgeHttpHash(c, claimed)
    if (early) {
      const proof = await early
      if (!proof.ok) return c.json({ error: 'unauthorized' }, 401)
      provenHash = claimed
      provenKey = proof.keyId
    }
  }
  const readLimit = provenHash ? maxBytes : Math.min(maxBytes, MAX_FRAME_BYTES)
  if (declared !== undefined && declared > readLimit) return c.json({ error: 'too_large' }, 413)
  let release: (() => void) | null = () => undefined
  if (hasBody && !provenHash && !(declared !== undefined && declared <= SMALL_BODY_BYTES)) {
    const services = c.get('services')
    release = (maxBytes > MAX_FRAME_BYTES ? uploadGate(services) : frameGate(services)).enter(ipOf(c))
  }
  if (!release) return c.json({ error: 'rate_limited' }, 429, { 'Retry-After': '5' })
  try {
    // Stops waiting when the request's 408 deadline fires, so the `finally` below always runs and the slot comes back.
    const read = await readBodyWithDeadline(c, readLimit)
    if (!read.ok)
      return read.why === 'timeout' ? c.json({ error: 'request_timeout' }, 408) : c.json({ error: 'too_large' }, 413)
    const body = read.body
    if (provenHash) {
      // Signed over `provenHash`; a body with any other hash is not what the Mac signed.
      if (fileSha256(body) !== provenHash) return c.json({ error: 'unauthorized' }, 401)
      return { keyId: provenKey, body }
    }
    const res = await verifyBridgeHttp(c, body)
    if (!res.ok) return c.json({ error: 'unauthorized' }, 401)
    return { keyId: res.keyId, body }
  } finally {
    release()
  }
}

routes.post('/bridge/post', ...frameBodyGuard, async (c) => {
  const auth = await bridgeAuth(c, MAX_FRAME_BYTES)
  if (auth instanceof Response) return auth
  if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
  let raw: unknown
  try {
    raw = JSON.parse(new TextDecoder().decode(auth.body))
  } catch {
    return c.json({ error: 'bad_frame' }, 400)
  }
  // Only reply, card.create, thread.upsert and inbox.update are accepted here (spec 3.8).
  if (!protocolRoutes.bridgePost.req.safeParse(raw).success) return c.json({ error: 'bad_frame' }, 400)
  const parsed = parseFrame(raw, { direction: 'bridge_to_relay' })
  if (!parsed.ok) return c.json({ error: parsed.code }, 400)
  const hub = rt(c).hub
  try {
    const { seq, duplicate } = hub.processBridgeDurable(parsed.frame, raw as Record<string, unknown>)
    if (!duplicate) await hub.runBridgeHandlers(auth.keyId, parsed.frame as Frame, raw as Record<string, unknown>)
    return c.json({ ack: { ref: parsed.frame.id, seq } })
  } catch (e) {
    if (e instanceof FrameRejected) return c.json({ error: e.code, message: e.message }, 400)
    throw e
  }
})

const BridgeMediaId = z.string().regex(/^md_[0-9A-HJKMNP-TV-Z]{26}$/)

routes.put('/bridge/media/:id', ...bridgeMediaBodyGuard, async (c) => {
  const auth = await bridgeAuth(c, maxMediaBytes(c))
  if (auth instanceof Response) return auth
  if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
  const id = c.req.param('id')
  if (!BridgeMediaId.safeParse(id).success) return c.json({ error: 'bad_request' }, 400)
  if (auth.body.length === 0) return c.json({ error: 'bad_request' }, 400)
  const sha = fileSha256(auth.body)
  const claimed = c.req.header('x-talos-sha256')
  if (claimed && claimed.toLowerCase() !== sha) return c.json({ error: 'sha256 mismatch' }, 400)
  const r = rt(c)
  // An MCP app page carries the CSP the owner approved. A bad or relay-covering header, a body that is not HTML, or one
  // over 8 MiB is refused before anything is stored; no header = an ordinary file (and a re-upload clears an old policy).
  let appCsp: AppCspT | undefined
  if (c.req.raw.headers.has(APP_CSP_HEADER)) {
    const decoded = decodeAppCspHeader(c.req.header(APP_CSP_HEADER), c.get('services').env.PUBLIC_ORIGIN)
    if (!decoded.ok) return c.json({ error: 'bad_app_csp', message: decoded.reason }, 400)
    if (sniffMime(auth.body, c.req.header('content-type') ?? '') !== 'text/html')
      return c.json({ error: 'bad_app_csp', message: 'an app page must be HTML' }, 400)
    if (auth.body.length > APP_PAGE_MAX_BYTES) return c.json({ error: 'too_large' }, 413)
    appCsp = decoded.csp
  }
  if (!r.media.roomFor(auth.body.length)) return c.json(RELAY_STORAGE_LOW, 507)
  const dur = Number(c.req.header('x-talos-duration-ms'))
  r.media.save({
    ...(appCsp ? { appCsp } : {}),
    id,
    bytes: auth.body,
    claimedMime: c.req.header('content-type') ?? '',
    name: decodeName(c.req.header('x-talos-name')),
    durationMs: Number.isFinite(dur) && dur > 0 ? Math.trunc(dur) : undefined,
    origin: 'bridge',
  })
  await r.hub.toApps({ type: 'media.ready', media_id: id })
  return c.json({ ok: true as const, media_id: id })
})

routes.delete('/bridge/media/:id', async (c) => {
  const auth = await bridgeAuth(c, 0)
  if (auth instanceof Response) return auth
  const id = c.req.param('id')
  if (!BridgeMediaId.safeParse(id).success) return c.json({ error: 'bad_request' }, 400)
  // only what the Mac sent for Listen (speak/service.ts names it so): no other file can go this way
  const r = rt(c)
  const row = r.store.getMediaRow(id)
  if (row && !(row.origin === 'bridge' && row.kind === 'audio' && /^read-aloud(-\d+)?\.[a-z0-9]+$/.test(row.name)))
    return c.json({ error: 'not_found' }, 404)
  await r.media.remove(id)
  return c.json({ ok: true as const })
})

routes.get('/bridge/media/:id', async (c) => {
  const auth = await bridgeAuth(c, 0)
  if (auth instanceof Response) return auth
  const id = c.req.param('id')
  if (!BridgeMediaId.safeParse(id).success) return c.json({ error: 'bad_request' }, 400)
  const data = rt(c).media.read(id)
  if (!data) return c.json({ error: 'not_found' }, 404)
  return new Response(asBody(data.bytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(data.bytes.length),
      'X-Talos-Sha256': data.row.sha256,
      'X-Talos-Mime': data.row.mime,
      'X-Talos-Name': encodeURIComponent(data.row.name),
    },
  })
})

// ---- static web app, with SPA fallback --------------------------------------------------------------------------

/** What a server made with a template shows until its first Mac has joined (the invite's own page, /join, works as always). */
const EMPTY_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>Talos server</title>
<body style="font:18px/1.5 system-ui,sans-serif;max-width:26em;margin:20vh auto;padding:0 1.25em">
<h1 style="font-size:1.3em">This is somebody's Talos server.</h1>
<p>If it is yours, open Talos on your Mac and paste this address.</p>
</body>
</html>
`

const compressIndex = compress()

routes.get('*', async (c, next) => {
  const path = new URL(c.req.url).pathname
  const dir = findRuntime(c.get('services'))?.webDir
  if (RESERVED.test(path) || !dir) return next()
  const { env } = c.get('services')
  if (path === '/' && env.OWN_FILE && !authState(c.get('services')).core.hasBridgeKey())
    return c.html(EMPTY_PAGE, 200, { 'Cache-Control': 'no-store' })
  const root = resolve(dir)
  const ask = {
    acceptEncoding: c.req.header('accept-encoding'),
    origin: requestOrigin(c),
    range: c.req.header('range'),
    ifRange: c.req.header('if-range'),
    ifNoneMatch: c.req.header('if-none-match'),
  }
  const direct = path === '/' ? null : fileResponse(root, decodeURIComponentSafe(path), ask)
  if (direct && path !== '/index.html') return direct
  if (!direct && extname(path)) return c.json({ error: 'not_found' }, 404)
  const index =
    direct ?? fileResponse(root, '/index.html', { origin: ask.origin, ifNoneMatch: ask.ifNoneMatch, page: path })
  if (!index) return next()
  index.headers.set('Permissions-Policy', appPermissions(path))
  return compressIndex(c, async () => {
    c.res = index
  })
})

function decodeURIComponentSafe(p: string): string {
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}
