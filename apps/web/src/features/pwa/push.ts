// Web push wiring. Permission is requested ONLY from a tap (`enablePush`); every open re-subscribes an existing grant
// without prompting. The platform adapter does all PushManager work (builder rule 9).
import { create } from 'zustand'
import { createHttp } from '../../lib/http.ts'
import { getPlatform, type PushPermission } from '../../lib/platform.ts'

const http = createHttp()
const FAKE = import.meta.env.VITE_FAKE === '1'

export async function getVapidKey(): Promise<string | null> {
  const env = import.meta.env.VITE_VAPID_PUBLIC_KEY
  if (typeof env === 'string' && env) return env
  try {
    const me = await http.get<{ vapid_public_key?: string }>('/api/me')
    return me.vapid_public_key ?? null
  } catch {
    return null
  }
}

// "Turn off" on this device. The browser keeps permission granted after an unsubscribe, so permission alone cannot say
// whether the owner switched push off: without this flag the next open's resubscribe would quietly turn it back on, and the
// status line would still read On. Per device (localStorage), cleared by `enablePush`.
const OFF_KEY = 'talos.push.off'
// A switch-off that storage refused to keep, held for this visit. Only then: while storage works it alone decides, so a
// Turn on in another tab still counts here.
let offHere = false
export function isPushOff(): boolean {
  if (offHere) return true
  try {
    return localStorage.getItem(OFF_KEY) === '1'
  } catch {
    return false
  }
}
function setPushOff(off: boolean): void {
  offHere = false
  try {
    if (off) localStorage.setItem(OFF_KEY, '1')
    else localStorage.removeItem(OFF_KEY)
  } catch {
    // storage full or blocked: the switch-off holds for this visit, it just does not survive a reload
    offHere = off
  }
}

// Turn-on stamp: a counter `enablePush` bumps before it subscribes. The browser subscription is shared by every tab, so a
// background refresh that was started earlier compares the stamp when it resumes: if it moved, a Turn on owns the
// subscription now and the refresh must neither drop it nor register it. The in-memory half covers blocked storage.
const ON_KEY = 'talos.push.on'
let turnOnsHere = 0
function turnOnStamp(): string {
  try {
    return `${turnOnsHere}:${localStorage.getItem(ON_KEY) ?? ''}`
  } catch {
    return `${turnOnsHere}:`
  }
}
function bumpTurnOn(): void {
  turnOnsHere++
  try {
    localStorage.setItem(ON_KEY, String((Number(localStorage.getItem(ON_KEY)) || 0) + 1))
  } catch {
    // storage blocked: only this tab's refreshes see the stamp
  }
}

type PushState = {
  permission: PushPermission
  /** The owner turned push off on this device (see OFF_KEY). */
  off: boolean
  refreshFailed: boolean
  busy: boolean
  message: string | null
  refresh(): void
}
export const usePushState = create<PushState>((set) => ({
  permission: 'default',
  off: isPushOff(),
  refreshFailed: false,
  busy: false,
  message: null,
  refresh() {
    set({ permission: getPlatform().push.permission(), off: isPushOff() })
  },
}))

/** Tap handler for "Turn on notifications". The only place that can show the permission prompt. */
export async function enablePush(): Promise<void> {
  const st = usePushState
  st.setState({ busy: true, message: null })
  bumpTurnOn()
  try {
    const key = await getVapidKey()
    if (!key) {
      st.setState({ message: 'Notifications are not set up on your server yet.' })
      return
    }
    const sub = await getPlatform().push.subscribe(key)
    if (!sub) {
      st.getState().refresh()
      st.setState({ message: 'Notifications are off for this app.' })
      return
    }
    await http.json('POST', '/api/push/subscribe', sub)
    setPushOff(false) // only a subscription the relay accepted clears the switch-off
    st.getState().refresh()
    st.setState({ refreshFailed: false, message: 'Notifications are on.' })
  } catch {
    // The browser or the relay refused: the row stays Off with Turn on, even though the browser may now hold permission,
    // and the next open does not quietly subscribe.
    setPushOff(true)
    st.getState().refresh()
    st.setState({ message: "Couldn't turn notifications on. Check notification settings on this device." })
  } finally {
    st.setState({ busy: false })
  }
}

// Key lookups can be discarded. Once a refresh reaches the browser or relay, Turn off must run its cleanup last.
let refreshGeneration = 0
let keyLookup = 0
let registering: Promise<void> | null = null

/** The longest a background refresh (and so Turn off, which waits for it) holds on one step before moving on. */
export const PUSH_POST_CAP_MS = 8000

/** Settles with `p`, or with `fallback` once the cap passes, so nothing waits on a request that never answers. */
function capped<T>(p: Promise<T>, fallback: T, onCap?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cap = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      onCap?.()
      resolve(fallback)
    }, PUSH_POST_CAP_MS)
  })
  return Promise.race([p, cap]).finally(() => clearTimeout(timer))
}

/**
 * Tap handler for "Turn off": this browser stops taking pushes, here and at the relay, and stays off across opens.
 * The switch-off flag is set only once the browser has really dropped its subscription. Before that a failure leaves the
 * subscription (and the pushes) alive, so the row must still read On and keep the Turn off button. The browser side takes
 * effect at once; the relay DELETE goes after a refresh in flight has settled (or hit the cap), so that refresh's POST
 * cannot leave an entry behind.
 */
export async function disablePush(): Promise<void> {
  const st = usePushState
  st.setState({ busy: true, message: null })
  let endpoint: string | null = null
  try {
    // The endpoint has to be read before the browser drops the subscription; the platform adapter hands it over via resubscribe.
    const key = await getVapidKey()
    const sub = key ? await getPlatform().push.resubscribe(key) : null
    endpoint = sub?.endpoint ?? null
    await getPlatform().push.unsubscribe()
  } catch {
    st.setState({ message: "Couldn't turn notifications off. Try again.", busy: false })
    return
  }
  refreshGeneration++ // only a Turn off that worked drops a refresh's POST
  setPushOff(true)
  st.getState().refresh()
  try {
    if (registering)
      await capped(
        registering.catch(() => {}),
        undefined,
      )
    if (endpoint && !FAKE) await http.json('DELETE', '/api/push/subscribe', { endpoint })
    st.setState({ message: 'Notifications are off on this device.' })
  } catch {
    // Off on this device for good; the relay drops a dead endpoint on its next push, so there is nothing to retry here.
    st.setState({ message: "Turned off on this device. The server hasn't confirmed yet and will stop on its own." })
  } finally {
    st.setState({ busy: false })
  }
}

export async function sendTestPush(): Promise<boolean> {
  try {
    const endpoint = await getPlatform().push.currentEndpoint?.()
    if (!endpoint) return false
    // An older server answers 204 even if only another device took the test.
    const result = await http.json<{ accepted: boolean } | undefined>('POST', '/api/push/test?via=web', { endpoint })
    return result?.accepted === true
  } catch {
    return false
  }
}

/** The iPhone row's test: asks about the phone alone, so a browser that took the push cannot hide Apple's refusal. */
export async function sendNativeTest(h: { json: typeof http.json } = http): Promise<boolean> {
  try {
    await h.json('POST', '/api/push/test?via=apns', {})
    return true
  } catch {
    return false
  }
}

/** On every open: if permission is already granted, refresh the subscription (no prompt). */
export async function resubscribeOnOpen(): Promise<void> {
  usePushState.getState().refresh()
  if (FAKE || usePushState.getState().busy || isPushOff() || getPlatform().push.permission() !== 'granted') return
  if (registering) return registering
  const generation = refreshGeneration
  const stamp = turnOnStamp()
  const lookup = ++keyLookup
  const current = () => generation === refreshGeneration && turnOnStamp() === stamp
  const report = (ok: boolean) => {
    if (current() && !isPushOff()) usePushState.setState({ refreshFailed: !ok })
  }
  const key = await getVapidKey()
  if (!current() || isPushOff()) return
  if (registering) return registering
  if (!key) {
    if (lookup === keyLookup) report(false)
    return
  }
  // Use whichever lookup yields a key first, even while a later one waits. Pending failures cannot replace its outcome.
  keyLookup++
  registering = (async () => {
    const sub = await getPlatform()
      .push.resubscribe(key)
      .catch(() => null)
    // Another tab may have turned push off while this one waited on the browser: re-read the flag, and give back a
    // subscription this refresh just made instead of registering it.
    // A Turn on that started since this refresh began owns the subscription (even if the flag is still set): leave it.
    if (turnOnStamp() !== stamp) return
    if (isPushOff()) {
      await getPlatform()
        .push.unsubscribe()
        .catch(() => {})
      return
    }
    if (!current()) return
    if (!sub) return report(false)
    const abort = new AbortController()
    const post = http
      .request('POST', '/api/push/subscribe', sub, { signal: abort.signal })
      .then(() => true)
      .catch(() => false)
    report(await capped(post, false, () => abort.abort()))
    // Another tab may have turned push off while the POST was out (its DELETE can have reached the relay first): take
    // back what was just registered. A Turn on since the start owns the subscription, so it is left alone, and this
    // tab's own Turn off (generation moved) sends its DELETE after this refresh settles.
    if (isPushOff() && current()) {
      await getPlatform()
        .push.unsubscribe()
        .catch(() => {})
      await http.json('DELETE', '/api/push/subscribe', { endpoint: sub.endpoint }).catch(() => {})
    }
  })()
  try {
    await registering
  } finally {
    registering = null
  }
}
