// The iPhone shell's push plugin (apps/mobile `TalosPush`, IOS-SPEC WP-I5). Feature-detected on the globals the shell
// injects: a browser, the Home Screen app, or an older shell build answers "no plugin" and nothing is called. Everything
// the plugin hands back is validated here, because it crosses from native code into the page.
//
// The plugin never talks to the relay and never receives a relay address: it asks iOS for permission and a token, and
// reports taps on a notification. The page signs and sends the registration.
import {
  APNS_ENVS,
  type ApnsEnvT,
  ApnsMark,
  ApnsToken,
  NativeNavigate,
  PHONE_PLAIN_REASONS,
  type PhonePlainReasonT,
  RawP256,
} from '@talos-app/protocol'
import { reportCaught } from '../features/problems/controller.ts'
import { choice, choiceGeneration } from '../features/pwa/nativeChoice.ts'
import type { TalosClient } from './client.ts'
import { createHttp } from './http.ts'
import { isNativeShell, listenToPlugin, nativePlugin } from './native.ts'

type Method = (options?: Record<string, unknown>) => Promise<unknown>
type Listener = (event: unknown) => void
type Plugin = Partial<Record<'getStatus' | 'register' | 'unregister', Method>> & {
  addListener?: (event: string, cb: Listener) => Promise<{ remove?: () => unknown }> | { remove?: () => unknown }
}

const plugin = (scope: unknown) => nativePlugin<Plugin>(scope, 'TalosPush')

/** True inside the iPhone shell, when this build of the shell has the push plugin. */
export function nativePushAvailable(scope: unknown = globalThis): boolean {
  return isNativeShell(scope) && plugin(scope) !== null
}

export type NativePermission = 'granted' | 'denied' | 'prompt'
/** Why `register` did not produce a token. `unavailable` = this build has no push capability (a free Apple account). */
export type NativePushFailure = 'denied' | 'unavailable' | 'prompt' | 'timeout' | 'failed' | 'invalid' | 'missing'

export class NativePushError extends Error {
  readonly code: NativePushFailure
  constructor(code: NativePushFailure) {
    super(code)
    this.name = 'NativePushError'
    this.code = code
  }
}

const FAILURES = new Set<NativePushFailure>(['denied', 'unavailable', 'prompt', 'timeout', 'failed'])
const CARD_PATH = /^\/card\/c_[0-9A-HJKMNP-TV-Z]{26}$/
/** The shell's one-time Approve token (TalosPushCore ApproveHandoff): 32 random bytes, base64url. */
const APPROVE_TOKEN = /^[A-Za-z0-9_-]{43}$/
const SHOWN = /^sha256:[0-9a-f]{64}$/

/**
 * What iOS holds for this app: the notification permission (anything unexpected reads as 'prompt', never as granted) and
 * whether this build can get a token at all (`capable: false` = it was signed without the push capability; an older shell
 * that does not say reads as capable, and the register call finds out).
 */
export async function nativeStatus(
  scope: unknown = globalThis,
): Promise<{ permission: NativePermission; capable: boolean }> {
  try {
    const p = plugin(scope)
    if (!nativePushAvailable(scope) || !p?.getStatus) throw new NativePushError('missing')
    const r = (await p.getStatus()) as { permission?: unknown; capable?: unknown } | null
    return {
      permission: r?.permission === 'granted' || r?.permission === 'denied' ? r.permission : 'prompt',
      capable: r?.capable !== false,
    }
  } catch (e) {
    if (e instanceof NativePushError) throw e
    return { permission: 'prompt', capable: true }
  }
}

export async function nativePermission(scope: unknown = globalThis): Promise<NativePermission> {
  return (await nativeStatus(scope)).permission
}

/**
 * Asks iOS for a token. `prompt: true` may show the permission dialog and must only come from a tap; `prompt: false`
 * only refreshes a grant the owner already gave. Throws NativePushError, never anything else.
 */
export async function registerNative(
  opts: { prompt: boolean },
  scope: unknown = globalThis,
): Promise<{ token: string; env: ApnsEnvT; mark?: string }> {
  const p = plugin(scope)
  if (!nativePushAvailable(scope) || !p?.register) throw new NativePushError('missing')
  let r: unknown
  try {
    r = await p.register({ prompt: opts.prompt })
  } catch (e) {
    const code = String((e as { code?: unknown; message?: unknown } | null)?.code ?? (e as Error | null)?.message ?? '')
    throw new NativePushError(FAILURES.has(code as NativePushFailure) ? (code as NativePushFailure) : 'invalid')
  }
  const token = ApnsToken.safeParse((r as { token?: unknown } | null)?.token)
  const env = (r as { env?: unknown } | null)?.env
  if (!token.success || !APNS_ENVS.includes(env as ApnsEnvT)) throw new NativePushError('invalid')
  const mark = ApnsMark.safeParse((r as { mark?: unknown } | null)?.mark)
  return { token: token.data, env: env as ApnsEnvT, ...(mark.success ? { mark: mark.data } : {}) }
}

export async function unregisterNative(scope: unknown = globalThis): Promise<void> {
  try {
    await plugin(scope)?.unregister?.()
  } catch {
    /* the relay forgetting the token is what stops pushes; iOS can keep its copy */
  }
}

/**
 * Taps on a notification (or on its Open / Approve button). The path is the in-app path the relay put in the payload; it
 * is validated like every path a shell may hand the page, and anything else is dropped. `Approve` opens the card armed (in memory, not in the URL):
 * its button gets focus and waits for a tap in the app, and nothing is approved by the link itself. An Approve on a TALOS_CARD
 * notification also carries the shell's one-time token (`approve`); it is passed on only in memory, and it means nothing until the
 * shell takes it back (`claimNativeApprove`).
 */
export function onNativePushAction(
  nav: (path: string, opts?: { arm?: string; approve?: string }) => void,
  scope: unknown = globalThis,
): () => void {
  if (!nativePushAvailable(scope)) return () => {}
  return listenToPlugin(plugin(scope), 'action', (event) => {
    const e = event as { navigate?: unknown; action?: unknown; approve?: unknown } | null
    const path = NativeNavigate.shape.path.safeParse(e?.navigate)
    if (!path.success) return
    // Approve on a card opens that card armed: it is shown with its button focused, waiting for a tap in the app.
    // Nothing approves by itself.
    // Only a bare /card/<id> path can be armed. Open, and every other path, never is.
    // The arm travels in memory (the second argument), never in the URL: a link in agent text cannot carry it.
    if (e?.action === 'approve' && CARD_PATH.test(path.data)) {
      const arm = path.data.slice('/card/'.length)
      const approve = typeof e.approve === 'string' && APPROVE_TOKEN.test(e.approve) ? e.approve : undefined
      nav(path.data, approve ? { arm, approve } : { arm })
    } else nav(path.data)
  })
}

/**
 * Spends an Approve token with the shell: the hash of what that notification displayed, once, for a token the shell made for
 * this card's Approve tap. `none` = the shell does not know it (made up, used, lapsed, another card's, an app relaunched since);
 * `unavailable` = the shell could not be asked (an older build, a page the shell does not serve, a failed call). Never throws.
 */
export async function claimNativeApprove(
  nonce: string,
  cardId: string,
  scope: unknown = globalThis,
): Promise<{ ok: true; shown: string } | { ok: false; why: 'none' | 'unavailable' }> {
  try {
    const p = plugin(scope) as { claimApprove?: Method } | null
    if (!nativePushAvailable(scope) || typeof p?.claimApprove !== 'function') return { ok: false, why: 'unavailable' }
    const r = (await p.claimApprove({ nonce, card: cardId })) as { shown?: unknown } | null
    return typeof r?.shown === 'string' && SHOWN.test(r.shown)
      ? { ok: true, shown: r.shown }
      : { ok: false, why: 'none' }
  } catch {
    return { ok: false, why: 'unavailable' }
  }
}

/** The app icon's number: what is waiting on the owner. Fire and forget; iOS ignores it without the Badge permission. */
export function setNativeBadge(count: number, scope: unknown = globalThis): void {
  try {
    const p = plugin(scope) as { setBadge?: Method } | null
    if (!nativePushAvailable(scope) || !p?.setBadge) return
    void Promise.resolve(p.setBadge({ count: Math.max(0, Math.min(99_999, Math.trunc(count))) })).catch(() => {})
  } catch {
    /* a native call must never break the page */
  }
}

// Apple only ever sees `thread:general` / `thread:inbox` for the two built-in threads and `thread:<opaque ref>` for every
// other (`forApple`, relay push.ts). So everything the phone does with a delivered notification, silencing it on screen
// or clearing it once read, is keyed on that ref, which the relay hands to a signed-in session.
const APPLE_NAMED = new Set(['general', 'inbox'])
const lookingUp = new Map<string, Promise<string | null>>()
const REF = /^r_[A-Za-z0-9_-]{16}$/

/** A plugin can be present even when the owner turned notifications off here or in iOS. Never prompt. */
export async function nativeNotificationsOn(scope: unknown): Promise<boolean> {
  if (!nativePushAvailable(scope) || choice() !== 'on') return false
  const status = await nativeStatus(scope).catch(() => null)
  return status?.permission === 'granted' && status.capable && choice() === 'on'
}

/**
 * The key Apple's notifications carry for a thread (`thread:<key>`): the id itself for General and Inbox, the relay's
 * opaque ref for any other thread, or null when it cannot be learned (signed out, offline, a thread the relay does not
 * know). Cached after the first answer; a failure is never cached, so the next call asks again.
 */
export async function appleThreadKey(thread: string, client: TalosClient): Promise<string | null> {
  if (APPLE_NAMED.has(thread)) return thread
  const { deviceId } = client.store.getState()
  if (!deviceId) return null
  // Same-origin storage, per pairing. The cache goes with the chats on sign-out.
  const storage = client.attachmentStorage
  const key = `push-ref:${deviceId}:${thread}`
  const pending = lookingUp.get(key)
  if (pending) return pending
  const generation = choiceGeneration()
  const current = () =>
    generation === choiceGeneration() && choice() === 'on' && deviceId === client.store.getState().deviceId
  const lookup = async () => {
    const saved = await storage?.get<unknown>('cache', key).catch(() => undefined)
    if (!current()) return null
    if (typeof saved === 'string' && REF.test(saved)) return saved
    const r = await createHttp().get<{ ref?: unknown }>(`/api/push/thread-ref/${encodeURIComponent(thread)}`)
    if (!current() || typeof r?.ref !== 'string' || !REF.test(r.ref)) return null
    void storage?.put('cache', key, r.ref).catch(() => {})
    return r.ref
  }
  const work = lookup()
    .catch(() => null)
    .finally(() => lookingUp.delete(key))
  lookingUp.set(key, work)
  return work
}

let viewingSeq = 0
/** The named thread on screen whose ref lookup failed: asked again when the socket next answers (`retryNativeViewing`). */
let unresolvedViewing: string | null = null

/**
 * The thread the page shows right now (null when none), so a push for it that arrives in the open app stays quiet.
 * A named thread is told to the shell by its ref (the only thing its notifications carry); until the ref is known nothing
 * is silenced, so the worst case is one banner, never a swallowed one.
 */
function setNativeViewing(thread: string | null, client: TalosClient, scope: unknown): void {
  const seq = ++viewingSeq
  try {
    const p = plugin(scope) as { setViewing?: Method } | null
    if (!nativePushAvailable(scope) || !p?.setViewing) return
    const tell = (key: string | null) => void Promise.resolve(p.setViewing?.({ thread: key })).catch(() => {})
    if (thread === null || APPLE_NAMED.has(thread)) {
      unresolvedViewing = null
      tell(thread)
      return
    }
    tell(null) // leaving the previous thread at once; the new one is told when its ref arrives
    unresolvedViewing = thread
    void nativeNotificationsOn(scope).then(async (on) => {
      if (!on || seq !== viewingSeq) return
      const key = await appleThreadKey(thread, client)
      if (seq !== viewingSeq) return // the owner has moved on since asking: drop it
      if (key) {
        unresolvedViewing = null
        tell(key)
      }
      // no key (offline, cold start): `unresolvedViewing` stays, and the next ready asks again
    })
  } catch {
    /* a native call must never break the page */
  }
}

/**
 * `setNativeViewing` for as long as the thread is on screen, told again each time the page becomes visible: the shell
 * forgets the thread when the app goes to the background. Returns the cleanup, which says no thread is on screen.
 */
export function watchNativeViewing(
  thread: string | null,
  client: TalosClient,
  scope: unknown = globalThis,
): () => void {
  setNativeViewing(thread, client, scope)
  const doc = (scope as { document?: Document }).document
  const again = () => {
    if (doc?.visibilityState === 'visible') setNativeViewing(thread, client, scope)
  }
  doc?.addEventListener('visibilitychange', again)
  return () => {
    doc?.removeEventListener('visibilitychange', again)
    setNativeViewing(null, client, scope)
  }
}

/** Asks again for the ref of a named thread on screen whose first lookup failed. A no-op when nothing is waiting. */
export function retryNativeViewing(scope: unknown, client: TalosClient): void {
  if (unresolvedViewing !== null) setNativeViewing(unresolvedViewing, client, scope)
}

/**
 * Takes read notifications off the lock screen and Notification Center: every delivered one whose `thread-id` is in `tags`
 * (`thread:<key>` or `card:<id>`). Fire and forget; an older shell without the method does nothing.
 */
export function clearNativeDelivered(
  tags: readonly string[],
  scope: unknown = globalThis,
  pendingCards?: string[],
): void {
  try {
    const p = plugin(scope) as { clearDelivered?: Method } | null
    if (!nativePushAvailable(scope) || !p?.clearDelivered) return
    if (pendingCards) void Promise.resolve(p.clearDelivered({ pendingCards })).catch(() => {})
    // the shell reads at most 50 tags a call (PushCore.maxClearTags)
    for (let i = 0; i < tags.length; i += 50)
      void Promise.resolve(p.clearDelivered({ tags: tags.slice(i, i + 50) })).catch(() => {})
  } catch {
    /* a native call must never break the page */
  }
}

/**
 * The two public keys the notification extension and the action signer use (docs/IOS-PUSH.md "Message text and quick
 * actions"). The shell makes them in the shared Keychain the first time and returns only the public halves. Null when this
 * build of the shell has no such call (an older app): notifications then stay the fixed phrase, nothing breaks.
 */
export async function nativeKeys(scope: unknown = globalThis): Promise<{ encPub: string; actPub: string } | null> {
  const p = plugin(scope) as { nativeKeys?: Method } | null
  if (!nativePushAvailable(scope) || typeof p?.nativeKeys !== 'function') return null
  const r = (await p.nativeKeys()) as { enc_pub?: unknown; act_pub?: unknown } | null
  const enc = RawP256.safeParse(r?.enc_pub)
  const act = RawP256.safeParse(r?.act_pub)
  if (!enc.success || !act.success) throw new NativePushError('invalid')
  return { encPub: enc.data, actPub: act.data }
}

/**
 * The public half of this phone's act-device key (made in the Secure Enclave the first time), and the signature of the
 * certificate the shell holds for it (`certOsig`; absent when it holds none). Null on an older shell or a phone with no
 * Secure Enclave: there is no software fallback.
 */
export async function actDeviceKey(scope: unknown = globalThis): Promise<{ actPub: string; certOsig?: string } | null> {
  const p = plugin(scope) as { actDeviceKey?: Method } | null
  if (!nativePushAvailable(scope) || typeof p?.actDeviceKey !== 'function') return null
  const r = (await p.actDeviceKey()) as { act_pub?: unknown; cert_osig?: unknown } | null
  const pub = RawP256.safeParse(r?.act_pub)
  if (!pub.success) return null
  return { actPub: pub.data, ...(typeof r?.cert_osig === 'string' ? { certOsig: r.cert_osig } : {}) }
}

/** Hands the shell the certificate the relay just accepted. The shell keeps it only if it names its own key. */
export async function storeActCert(certJson: string, scope: unknown = globalThis): Promise<void> {
  const p = plugin(scope) as { storeActCert?: Method } | null
  if (!nativePushAvailable(scope) || typeof p?.storeActCert !== 'function') throw new NativePushError('missing')
  await p.storeActCert({ cert: certJson })
}

/** True when this build of the shell can hold a grant at all (an older one cannot, so there is nothing to revoke). */
export function nativeGrantSupported(scope: unknown = globalThis): boolean {
  const p = plugin(scope) as { nativeKeys?: unknown } | null
  return nativePushAvailable(scope) && typeof p?.nativeKeys === 'function'
}

/** Hands the shell the grant the relay just accepted. The shell keeps it only if it names its own keys. */
export async function storeNativeGrant(grantJson: string, scope: unknown = globalThis): Promise<void> {
  const p = plugin(scope) as { storeGrant?: Method } | null
  if (!nativePushAvailable(scope) || typeof p?.storeGrant !== 'function') throw new NativePushError('missing')
  await p.storeGrant({ grant: grantJson })
}

function expectedRefusal(e: unknown): boolean {
  const o = e as { message?: unknown; code?: unknown } | null
  const text = `${typeof o?.message === 'string' ? o.message : ''} ${typeof o?.code === 'string' ? o.code : ''}`
  return /no relay|not allowed from this page/i.test(text)
}

/**
 * Turn off or sign out: the shell deletes the grant and both private keys. Never throws; a shell without the call has none.
 * A shell that rejects (its key wipe failed) is logged and reported, never swallowed, and returns false; no caller waits on it.
 */
export async function clearNativeGrant(scope: unknown = globalThis): Promise<boolean> {
  try {
    await (plugin(scope) as { clearGrant?: Method } | null)?.clearGrant?.()
    return true
  } catch (e) {
    // "no relay" and "not allowed from this page" are states the shell expects (signed out, a foreign page): not a wipe failure.
    console.error('[talos] the phone could not clear its notification keys', e)
    if (!expectedRefusal(e)) reportCaught(e)
    return false
  }
}

/** What the phone's notification extension reported through TalosPush: a reason, the id of the seal it could not open, and when (ms). */
export type PhonePlain = { reason: PhonePlainReasonT; id: string; at: number }

const SEAL_ID = /^[A-Za-z0-9_-]{22}$/

/** Checks what crossed from native code: a known phone reason and a time, or null. */
export function parsePhonePlain(raw: unknown): PhonePlain | null {
  const r = raw as { reason?: unknown; id?: unknown; at?: unknown } | null
  if (typeof r !== 'object' || r === null) return null
  if (!PHONE_PLAIN_REASONS.includes(r.reason as PhonePlainReasonT)) return null
  if (typeof r.id !== 'string' || !SEAL_ID.test(r.id)) return null
  const ms = typeof r.at === 'number' ? r.at : typeof r.at === 'string' ? Date.parse(r.at) : Number.NaN
  if (!Number.isFinite(ms) || ms <= 0) return null
  // Below 1e11 is seconds (that is 1973 in ms), not milliseconds: a phone that sent seconds is understood, not trusted blindly.
  const at = ms < 1e11 ? Math.floor(ms) * 1000 : ms
  return { reason: r.reason as PhonePlainReasonT, id: r.id, at }
}

/**
 * The reason the phone's notification extension gave the last time it showed the plain phrase instead of the message text
 * (`lastPlainReason` on TalosPush: `{ reason, id, at }`). Null when this build of the shell has no such call, or it says nothing
 * usable: the page then goes by what the relay says. Never throws.
 */
export async function nativeLastPlainReason(scope: unknown = globalThis): Promise<PhonePlain | null> {
  try {
    const p = plugin(scope) as { lastPlainReason?: Method } | null
    if (!nativePushAvailable(scope) || typeof p?.lastPlainReason !== 'function') return null
    return parsePhonePlain(await p.lastPlainReason())
  } catch {
    return null
  }
}
