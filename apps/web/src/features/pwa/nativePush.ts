// Native push for the iPhone app (IOS-SPEC WP-I5): the state the Settings row shows, and the three things it can do. The
// state is read from two places that can each disagree with the other (iOS holds the permission, the relay holds the
// token) and the row says what is actually true, including "Needs setup" when push cannot work yet.
//
//   permission is asked ONLY from a tap (`enableNativePush`). Opening the app never prompts: if iOS already says
//   "granted" and the relay knows this phone, the token is refreshed quietly (`refreshNativeOnOpen`).
import {
  type ApnsEnvT,
  type ApnsStatusT,
  b64urlEncode,
  GRANT_MAX_LIFETIME_MS,
  GRANT_RENEW_BEFORE_MS,
  GRANT_SCOPES,
} from '@talos-app/protocol'
import { create } from 'zustand'
import { type TalosClient, TalosClientError } from '../../lib/client.ts'
import { createHttp, type Http, HttpError } from '../../lib/http.ts'
import { isNativeShell } from '../../lib/native.ts'
import {
  clearNativeGrant,
  NativePushError,
  nativeGrantSupported,
  nativeKeys,
  nativeLastPlainReason,
  nativePermission,
  nativePushAvailable,
  nativeStatus,
  registerNative,
  storeNativeGrant,
  unregisterNative,
} from '../../lib/nativePush.ts'
import { ensureActDevice } from './nativeActDevice.ts'
import {
  choice,
  choiceGeneration,
  grantStored,
  hideWordsOffer,
  resetNativeChoicesForTests,
  setChoice,
  setGrantStored,
  setTextChoice,
  setTextPref,
  textChoice,
  textPref,
  wantsText,
  wordsOfferWanted,
} from './nativeChoice.ts'
import { lastPushLine } from './plainPushWords.ts'

/** What the row and the Home card say when Turn on worked but the words did not. */
export const TEXT_FAILED_NOTE = "Notifications are on, but message words didn't turn on."

export type NativePushView =
  | { kind: 'hidden' }
  | { kind: 'checking' }
  /** Push cannot work yet. `why` says what is missing, in words the row can show. */
  | { kind: 'needs_setup'; why: 'build' | 'server' | 'capability' }
  | { kind: 'off' }
  | { kind: 'blocked' }
  | { kind: 'on' }
  | { kind: 'error'; message: string }

type State = {
  view: NativePushView
  busy: boolean
  note: string | null
  /** Text is on only when the owner chose it, this phone holds the keys, and the relay holds the grant. Null = not known. */
  rich: boolean | null
  /** The owner's choice is "no text" but the relay still holds a grant: taking it back has not reached the server yet. */
  pendingRevoke: boolean
  /** Turn on tried to make the words and could not: the row says so and offers Try again. */
  textFailed: boolean
  /** The one-time question to a page whose older "off" was kept: show message words? */
  wordsOffer: boolean
  /** "Why was that push plain?": the line about the last message push, or null before the first one. */
  lastPush: string | null
}
export const useNativePush = create<State>(() => ({
  view: isNativeShell() ? { kind: 'checking' } : { kind: 'hidden' },
  busy: false,
  note: null,
  rich: null,
  pendingRevoke: false,
  textFailed: false,
  wordsOffer: false,
  lastPush: null,
}))

const set = (p: Partial<State>) => useNativePush.setState(p)

/** Bumped by every tap that changes the owner's choice; an in-flight refresh that started before it must not post. */
let epoch = 0
/** A registration failed because this build has no push capability. Stays until the page reloads (a rebuilt app) or a token arrives. */
let capabilityMissing = false
const defaultHttp = createHttp()

type Deps = { client: TalosClient; http?: Http; scope?: unknown; now?: () => Date }

// Only relay writes queue behind each other. Turn off can proceed while a refresh is still signing.
const tokenWrites = new Map<string, Promise<void>>()

async function postSigned(
  d: Deps,
  body: { op: 'register'; token: string; env: ApnsEnvT; mark?: string } | { op: 'unregister' },
  current: () => boolean = () => true,
): Promise<void> {
  const frame = await d.client.signOwnerFrame({
    v: 1,
    type: 'push.apns',
    ...body,
    ts: (d.now?.() ?? new Date()).toISOString(),
    nonce: b64urlEncode(crypto.getRandomValues(new Uint8Array(18))),
  })
  const post = async () => {
    if (current()) await (d.http ?? defaultHttp).json('POST', '/api/push/apns', frame)
  }
  const previous = tokenWrites.get(frame.device_id)
  // Even a failed register must let the next unregister through.
  const write = previous ? previous.then(post, post) : post()
  tokenWrites.set(frame.device_id, write)
  try {
    await write
  } finally {
    if (tokenWrites.get(frame.device_id) === write) tokenWrites.delete(frame.device_id)
  }
}

type GrantStatus = { registered: boolean; exp?: string }

/**
 * Makes this phone's notification grant: the shell makes (or returns) its two public keys, the device key signs them, the
 * relay accepts the grant, and only then is the grant handed back to the shell. A shell without the call, or any failure,
 * leaves notifications as the fixed phrase; it never fails Turn on. Returns whether the phone now has a grant.
 */
export async function registerNativeGrant(d: Deps, stillOnIn: () => boolean = () => true): Promise<boolean> {
  const scope = d.scope ?? globalThis
  // Sign-out or a revoke while the relay was taking the grant ends the attempt, whoever asked for it.
  const gen = choiceGeneration()
  const stillOn = () => stillOnIn() && gen === choiceGeneration()
  try {
    const keys = await nativeKeys(scope)
    if (!keys || !stillOn()) return false
    const now = (d.now?.() ?? new Date()).getTime()
    const frame = await d.client.signOwnerFrame({
      v: 1,
      type: 'native.grant',
      enc_pub: keys.encPub,
      act_pub: keys.actPub,
      scopes: [...GRANT_SCOPES],
      ts: new Date(now).toISOString(),
      exp: new Date(now + GRANT_MAX_LIFETIME_MS).toISOString(),
      nonce: b64urlEncode(crypto.getRandomValues(new Uint8Array(18))),
    })
    if (!stillOn()) return false
    await (d.http ?? defaultHttp).json('POST', '/api/push/grant', frame)
    if (!stillOn()) {
      // Turn off ran while the relay was taking the grant. Its revoke may already have been sent, so take this one back too
      // and keep the keys off the phone.
      await revokeNativeGrant(d)
      return false
    }
    try {
      await storeNativeGrant(JSON.stringify(frame), scope)
    } catch {
      // The relay accepted a grant the phone could not keep: it could never open anything, and the relay would go on
      // sealing text for keys that are not there. Take it back rather than leave the two sides disagreeing.
      await revokeNativeGrant(d)
      return false
    }
    if (!stillOn()) {
      // Signed out (or turned off) while the Keychain write was open: the keys must not outlive it, here or at the relay.
      await revokeNativeGrant(d)
      return false
    }
    setGrantStored(true)
    await ensureActDevice(d, stillOn)
    return true
  } catch {
    return false
  }
}

/**
 * Takes the grant away, on this phone first (so nothing more can be signed) and then at the relay. Returns whether the
 * relay confirmed; false means the phone is clear but the server still holds the grant, and `reconcileGrant` retries on
 * every open until it is gone.
 */
async function revokeNativeGrant(d: Deps): Promise<boolean> {
  if (!nativeGrantSupported(d.scope ?? globalThis)) return true // an older shell never made one
  await clearNativeGrant(d.scope ?? globalThis)
  setGrantStored(false)
  try {
    const frame = await d.client.signOwnerFrame({
      v: 1,
      type: 'native.grant.revoke',
      ts: (d.now?.() ?? new Date()).toISOString(),
      nonce: b64urlEncode(crypto.getRandomValues(new Uint8Array(18))),
    })
    await (d.http ?? defaultHttp).json('POST', '/api/push/grant', frame)
    return true
  } catch {
    // Turn off must not fail on this. The phone can no longer open or sign anything, the row says the server has not
    // confirmed, and the next open asks again; the grant also ends by its own date (30 days at most).
    return false
  }
}

/**
 * The owner's choice is "no text" (never tapped, tapped off, signed out, blocked, or page storage cleared) but the relay
 * still holds a grant for this phone: take it back. Quiet; any failure is retried on the next open. Returns whether the
 * relay still holds one afterwards.
 */
async function reconcileGrant(d: Deps, st: GrantStatus, started: number): Promise<boolean> {
  if (!st.registered) return false
  if (textChoice() === 'on') return true // the owner wants text; renewing it is `renewNativeGrant`'s job
  if (epoch !== started || useNativePush.getState().busy) return true // a tap is changing it right now
  const ok = await revokeNativeGrant(d)
  return !ok
}

/** Renews a grant that is missing or has less than 20 days left. Quiet; run after a token refresh on open. */
async function renewNativeGrant(d: Deps, stillOn: () => boolean): Promise<void> {
  if (!nativeGrantSupported(d.scope ?? globalThis)) return
  // Text was never turned on, or was turned off: a missing grant is the owner's answer, not a fault to repair.
  if (textChoice() !== 'on') return
  const st = await (d.http ?? defaultHttp).get<GrantStatus>('/api/push/grant').catch(() => null)
  if (!st) return
  const left = st.registered && st.exp ? Date.parse(st.exp) - (d.now?.() ?? new Date()).getTime() : 0
  // The relay's grant is only good if this phone still holds the keys that go with it (idle expiry and sign-out empty the
  // Keychain while the relay keeps its copy).
  if (left >= GRANT_RENEW_BEFORE_MS && grantStored()) {
    set({ rich: true })
    await ensureActDevice(d, stillOn)
    return
  }
  const rich = await registerNativeGrant(d, () => stillOn() && textChoice() === 'on')
  // A Turn off during the renewal owns the row; do not write a stale answer over it.
  if (stillOn()) set({ rich, pendingRevoke: false })
}

/**
 * The one rule for "iOS says notifications are blocked", shared by the Settings row and the open-time refresh. The owner's text
 * applied text ends and the phone's keys go, whether or not the relay can be reached, so opening the app after a re-allow
 * never brings words back by itself; only the owner's Turn on tap does, and it reads their decision (`textPref`), or the
 * default if they never made one. If the relay still holds this phone's token it is told to forget it and the grant is taken back.
 * Quiet: a failure here is retried by the next open.
 */
async function denyLocally(d: Deps): Promise<void> {
  setTextChoice('off')
  if (nativeGrantSupported(d.scope ?? globalThis)) {
    await clearNativeGrant(d.scope ?? globalThis) // logs a failed wipe itself; ending the text choice does not wait on it
    setGrantStored(false)
  }
}
async function enforceDenied(d: Deps, registered: boolean, started: number): Promise<void> {
  await denyLocally(d)
  if (epoch !== started) return
  try {
    // A grant can outlive the token (the relay dropped the token, the grant stayed): ask, and take it back if it is there.
    if (nativeGrantSupported(d.scope ?? globalThis)) {
      const g = await (d.http ?? defaultHttp).get<GrantStatus>('/api/push/grant').catch(() => null)
      if ((g ? g.registered : registered) && epoch === started) await revokeNativeGrant(d)
    }
    if (registered && epoch === started) {
      setChoice('off')
      await postSigned(d, { op: 'unregister' }, () => epoch === started)
    }
  } catch {
    /* the next open asks again */
  }
}

/** Words for a relay refusal, so the row can tell the owner what to do. */
function describeFailure(e: unknown): NativePushView {
  if (e instanceof HttpError) {
    const code = (e.body as { error?: string } | undefined)?.error
    if (e.status === 409 && code === 'not_configured') return { kind: 'needs_setup', why: 'server' }
    if (e.status === 400 && code === 'stale')
      return { kind: 'error', message: "This phone's clock is off. Set date and time to automatic, then try again." }
    if (e.status === 403 || e.status === 401)
      return { kind: 'error', message: 'Your Mac has not confirmed this phone yet.' }
  }
  if (e instanceof TalosClientError && e.code === 'rate_limited')
    return { kind: 'error', message: 'Too many tries. Wait a few minutes.' }
  return { kind: 'error', message: "Couldn't reach your server. Try again." }
}

/** A tap owns the row until it finishes, including its own read after the change. */
export async function refreshNativePush(d: Deps): Promise<NativePushView> {
  const { busy, view } = useNativePush.getState()
  if (busy) return view
  return readNativePushView(d)
}

/** Reads the truth: shell plugin, relay configuration, iOS permission, and whether the relay has this phone's token. */
async function readNativePushView(d: Deps): Promise<NativePushView> {
  textPref() // classify an older page before anything below records a choice on it
  const scope = d.scope ?? globalThis
  const started = epoch
  // One token for the whole read: a tap (epoch) or a sign-out (choice generation) that lands while it is out owns the state.
  const gen = choiceGeneration()
  const stale = () => epoch !== started || gen !== choiceGeneration()
  let view: NativePushView
  let deniedRegistered: boolean | null = null
  let last: ApnsStatusT['last']
  if (!isNativeShell(scope)) view = { kind: 'hidden' }
  else if (!nativePushAvailable(scope)) view = { kind: 'needs_setup', why: 'build' }
  else if (capabilityMissing) view = { kind: 'needs_setup', why: 'capability' }
  else {
    try {
      const st = await (d.http ?? defaultHttp).get<ApnsStatusT>('/api/push/apns')
      last = st.last
      if (!st.configured) view = { kind: 'needs_setup', why: 'server' }
      else {
        const { permission: perm, capable } = await nativeStatus(scope)
        if (capable && perm === 'denied') deniedRegistered = st.registered
        view = !capable
          ? { kind: 'needs_setup', why: 'capability' }
          : perm === 'denied'
            ? { kind: 'blocked' }
            : perm === 'granted' && st.registered
              ? { kind: 'on' }
              : { kind: 'off' }
      }
    } catch (e) {
      view = e instanceof HttpError && e.status === 404 ? { kind: 'needs_setup', why: 'server' } : describeFailure(e)
      // A status check that failed is "couldn't check", never a guess in either direction.
      if (view.kind === 'error') view = { kind: 'error', message: "Couldn't check notifications. Try again." }
    }
  }
  if (stale()) return view
  // A note belongs to the view it was written under ("Notifications are on." must not sit under Blocked).
  useNativePush.setState((s) => ({ view, ...(s.view.kind !== view.kind ? { note: null } : {}) }))
  // Blocked: the text choice ends here too, not only on an open (a block seen only by this row must still end it).
  if (deniedRegistered !== null) await enforceDenied(d, deniedRegistered, started)
  if (stale()) return view
  // Text in the notification needs a grant at the relay; whether it has one is a separate fact from "push is on".
  if (view.kind === 'on' && nativeGrantSupported(scope)) {
    const st = await (d.http ?? defaultHttp).get<GrantStatus>('/api/push/grant').catch(() => null)
    if (stale()) return view
    // A read that failed, or a view that is not on, says nothing about a revoke still owed: only a successful revoke clears it.
    if (!st) set({ rich: null })
    else {
      const wanted = textChoice() === 'on' && grantStored()
      // Both sides must agree before the row says text is on; if the owner said no and the server still has one, say so.
      set({ rich: wanted && st.registered, pendingRevoke: !wanted && st.registered })
    }
  } else set({ rich: null })
  // The line about the last push: the relay's answer, plus the phone's own reason if this build of the app can give one.
  const plain = view.kind === 'on' ? await nativeLastPlainReason(scope) : null
  if (stale()) return view
  set({ lastPush: view.kind === 'on' ? lastPushLine(last, plain) : null })
  const s = useNativePush.getState()
  set({
    wordsOffer: view.kind === 'on' && s.rich === false && wordsOfferWanted(),
    ...(view.kind !== 'on' || s.rich === true ? { textFailed: false } : {}),
  })
  return view
}

/** Turn on starts with no grant anywhere: keys off the phone always, and the relay's copy revoked if it has one (or we cannot tell). */
async function dropGrantForTurnOn(d: Deps): Promise<void> {
  const scope = d.scope ?? globalThis
  if (!nativeGrantSupported(scope)) return
  const st = await (d.http ?? defaultHttp).get<GrantStatus>('/api/push/grant').catch(() => null)
  if (grantStored() || st === null || st.registered) await revokeNativeGrant(d)
  else await clearNativeGrant(scope)
}

/** Tap handler for "Turn on". The only place that can show the iOS permission dialog. */
export async function enableNativePush(d: Deps): Promise<void> {
  if (useNativePush.getState().busy) return
  set({ busy: true, note: null, textFailed: false })
  epoch++
  const started = epoch
  const gen = choiceGeneration() // a sign-out while the register POST is out must not end in a grant or a recorded 'on'
  try {
    // The words default applies here and nowhere else: the owner's decision if there is one (a tap on Show message text or
    // Use a fixed phrase only, or an older page's kept "off"), else the shared PUSH_TEXT_DEFAULT. Opening the app never decides.
    const wantText = wantsText()
    // Text starts off for this attempt; it is set to on only after a grant is stored. A leftover 'on' must not come back by itself.
    setTextChoice('off')
    // ...and any grant still alive from before (the relay kept one, or the phone still holds keys) is taken back first:
    // otherwise the relay would go on sealing text for a row that says fixed phrase. A relay that cannot be reached leaves
    // `pendingRevoke` on the row and the next open asks again.
    await dropGrantForTurnOn(d)
    const { token, env, mark } = await registerNative({ prompt: true }, d.scope ?? globalThis)
    capabilityMissing = false
    // The registration is strict. Send the extra signed field only to a relay that knows it.
    const accepts = mark && (await (d.http ?? defaultHttp).get<ApnsStatusT>('/api/push/apns')).accepts_mark
    if (gen !== choiceGeneration()) return
    await postSigned(d, { op: 'register', token, env, ...(accepts && mark ? { mark } : {}) })
    if (gen !== choiceGeneration()) return // signed out meanwhile: the page belongs to no one now
    setChoice('on')
    // Words and the Reply / Approve buttons: one tap, same busy span. A grant that cannot be made never fails Turn on (the
    // notifications are on, as a fixed phrase) but it is never reported as on: the row says it did not turn on, with Try again.
    // An older shell with no key calls says nothing about text.
    let textFailed = false
    if (wantText && nativeGrantSupported(d.scope ?? globalThis)) {
      const ok = await registerNativeGrant(
        d,
        () => epoch === started && gen === choiceGeneration() && choice() !== 'off',
      )
      if (ok && gen === choiceGeneration() && choice() !== 'off') setTextChoice('on')
      else textFailed = true
    }
    await readNativePushView(d)
    const rich = useNativePush.getState().rich
    set({
      textFailed: textFailed || (wantText && rich === false),
      note:
        textFailed || (wantText && rich === false)
          ? TEXT_FAILED_NOTE
          : rich === true
            ? 'Notifications are on, with message words.'
            : 'Notifications are on.',
    })
  } catch (e) {
    if (e instanceof NativePushError) {
      if (e.code === 'denied') set({ view: { kind: 'blocked' } })
      else if (e.code === 'unavailable') {
        capabilityMissing = true
        set({ view: { kind: 'needs_setup', why: 'capability' } })
      } else if (e.code === 'missing') set({ view: { kind: 'needs_setup', why: 'build' } })
      else set({ view: { kind: 'error', message: "Couldn't turn notifications on. Try again." } })
    } else set({ view: describeFailure(e) })
  } finally {
    set({ busy: false })
  }
}

/**
 * The "message text" switch, separate from Turn off. Off: the grant is taken away on the phone first (nothing more can be
 * signed or opened) and then at the relay, and notifications keep working as the fixed phrase. On: a new grant, made now,
 * from a tap. Either way the choice is remembered, so opening the app never flips it back.
 */
export async function setNativeText(d: Deps, on: boolean): Promise<void> {
  if (useNativePush.getState().busy) return
  set({ busy: true, note: null })
  epoch++ // an open-time renewal that is mid-flight must not bring a grant back
  const gen = choiceGeneration() // a sign-out while the grant is being made must not end in text on
  setTextPref(on ? 'on' : 'off') // the owner's decision: kept across Turn off and Turn on, and it ends the one-time offer
  set({ wordsOffer: false })
  try {
    if (on) {
      const made = await registerNativeGrant(d)
      const ok = made && gen === choiceGeneration()
      if (ok) setTextChoice('on')
      set({
        rich: ok,
        textFailed: !ok,
        ...(ok ? { pendingRevoke: false } : {}),
        note: ok ? 'Message text is on.' : "Couldn't turn on message text. Notifications still work.",
      })
    } else {
      setTextChoice('off')
      const gone = await revokeNativeGrant(d)
      set({
        rich: false,
        pendingRevoke: !gone,
        note: gone
          ? 'Notifications now show a fixed phrase.'
          : "Message text is off on this phone. Your server hasn't confirmed yet; Talos will keep trying.",
      })
    }
  } finally {
    set({ busy: false })
  }
}

/** "Not now" on the one-time question: it does not come back. Makes no grant and changes nothing else. */
export function dismissWordsOffer(): void {
  hideWordsOffer()
  set({ wordsOffer: false })
}

export async function disableNativePush(d: Deps): Promise<void> {
  if (useNativePush.getState().busy) return
  set({ busy: true, note: null })
  epoch++
  setChoice('off')
  setTextChoice('off') // applied text ends with notifications; the owner's decision (textPref) stays, and the next Turn on tap reads it
  try {
    const gone = await revokeNativeGrant(d)
    await postSigned(d, { op: 'unregister' })
    await unregisterNative(d.scope ?? globalThis)
    set({ rich: false, pendingRevoke: !gone })
    await readNativePushView(d)
    set({ note: 'Notifications are off.' })
  } catch (e) {
    set({ view: describeFailure(e) })
  } finally {
    set({ busy: false })
  }
}

/**
 * On every open, never prompting: if iOS already allows notifications and the relay knows this phone, hand the relay the
 * current token (iOS may have rotated it). Anything else does nothing.
 */
export async function refreshNativeOnOpen(d: Deps): Promise<void> {
  const scope = d.scope ?? globalThis
  if (!nativePushAvailable(scope)) return
  textPref() // classify an older page before anything below records a choice on it
  const started = epoch
  const gen = choiceGeneration()
  const stillOn = () => epoch === started && gen === choiceGeneration() && choice() !== 'off'
  try {
    // The permission is read before the network, so an offline open still ends the text choice on a block.
    const perm = await nativePermission(scope)
    if (perm === 'denied') await denyLocally(d)
    const st = await (d.http ?? defaultHttp).get<ApnsStatusT>('/api/push/apns')
    if (!st.configured) return
    if (perm === 'denied') {
      // iOS notifications are off for Talos but the relay still holds a token: APNs would keep answering 200 and the
      // relay would think the phone was told. Tell it (M4). The owner's choice becomes 'off' until Turn on is tapped again.
      await enforceDenied(d, st.registered, started)
      return
    }
    // A "no text" choice the relay has not heard yet (offline when it was tapped, signed out, storage cleared): say it again.
    if (nativeGrantSupported(scope)) {
      const g = await (d.http ?? defaultHttp).get<GrantStatus>('/api/push/grant').catch(() => null)
      if (g) {
        const held = await reconcileGrant(d, g, started)
        set({ pendingRevoke: held && textChoice() !== 'on' })
      }
    }
    // Only a phone the owner turned on (or the relay still holds, after cleared page storage) registers again; an explicit 'off' always wins.
    // The relay forgetting the token (Apple's 410 after a rotation) is not a reason to stay silent (M1).
    const chosen = choice()
    if (perm !== 'granted' || chosen === 'off' || (chosen === null && !st.registered)) return
    const { token, env, mark } = await registerNative({ prompt: false }, scope)
    // Turn off (or on) while iOS was thinking wins: do not post a token the owner just withdrew (L4).
    if (!stillOn()) return
    await postSigned(d, { op: 'register', token, env, ...(st.accepts_mark && mark ? { mark } : {}) }, stillOn)
    // an expired sign-in or cleared page storage forgot the choice, though this phone's notifications never went off
    if (stillOn() && choice() === null) setChoice('on')
    if (stillOn()) await renewNativeGrant(d, stillOn)
  } catch {
    /* quiet by design: Settings shows the truth when the owner looks */
  }
}

/** Tests only: forget what this page load remembered. */
export function resetNativePushForTests(opts: { keepStorage?: boolean } = {}): void {
  epoch = 0
  capabilityMissing = false
  resetNativeChoicesForTests(opts)
}

/**
 * Re-checks when the app comes back to the front, at most once every 5 minutes: a suspended app that resumes is not a cold
 * start, and iOS may have rotated the token or the owner changed the permission while it slept (review R10). `push_apns`
 * allows 60 registrations an hour per IP; this spends at most 12 an hour, and the open-time refresh runs once per page load
 * (not per route change or `me` re-read).
 */
export function startNativeResume(d: Deps, opts: { now?: () => number; every?: number } = {}): () => void {
  if (typeof document === 'undefined') return () => {}
  const now = opts.now ?? Date.now
  const every = opts.every ?? 5 * 60_000
  let last = now()
  const on = () => {
    if (document.visibilityState !== 'visible' || now() - last < every) return
    last = now()
    void refreshNativeOnOpen(d)
  }
  document.addEventListener('visibilitychange', on)
  return () => document.removeEventListener('visibilitychange', on)
}
