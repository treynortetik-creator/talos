// `/open/<ref>`: where an iPhone notification for a named thread points. Apple only ever saw the opaque reference; the
// signed-in app asks the relay what it means.
import { ThreadId } from '@talos-app/protocol'
import { createHttp } from '../../lib/http.ts'

const OPEN = /^\/open\/([^/?#]+)$/
/** How long a tap keeps the current view while the relay is asked. Past it the tap must show something. */
export const KEEP_VIEW_MS = 2000

/** The thread path the reference means, or null when it does not resolve to a real thread id. Never rejects. */
export async function resolvePushRef(ref: string): Promise<string | null> {
  try {
    const r = await createHttp().get<{ thread_id?: string }>(`/api/push/ref/${encodeURIComponent(ref)}`)
    const t = ThreadId.safeParse(r.thread_id)
    return t.success ? `/t/${t.data}` : null
  } catch {
    return null
  }
}

/** History state of a navigation the app starts by itself: it is not the owner going somewhere. */
export const BY_APP = { byApp: true } as const

interface Tap {
  path: string
  /** The owner went somewhere else since: the tap is over. */
  left(): boolean
  drop(): void
}
let waiting: Tap | null = null

const address = () => location.pathname + location.search
const entry = () => history.state as { idx?: number | null; usr?: { byApp?: boolean } | null } | null
/** null on an entry a notification or the Mac app opened: those are not numbered, and a replace keeps that. */
const number = () => entry()?.idx ?? null

/**
 * Watches for the owner going somewhere else. The address alone cannot say: the app moves by itself too (a session that ends,
 * a removed thread, a card that is gone), always by replacing the entry it is on. The owner's moves add an entry (the router
 * numbers them in `idx`) or go back (popstate). A sheet or picture opens and closes as an entry at the same address, which is
 * not going anywhere.
 */
function watchOwner(): { left(): boolean; stop(): void } {
  const at = address()
  const idx = number()
  let popped = false
  const onPop = () => {
    popped = true
  }
  addEventListener('popstate', onPop)
  return {
    left: () => {
      if (address() === at) return false
      return popped || (number() !== idx && entry()?.usr?.byApp !== true)
    },
    stop: () => removeEventListener('popstate', onPop),
  }
}

/**
 * Opens a tapped notification's path in the running app. A `/open/<ref>` is resolved first, with the view the owner is
 * looking at still up, so the switch goes straight to the thread instead of through an "Opening…" page. The `/open/<ref>`
 * route still does the job when the relay does not name a thread within KEEP_VIEW_MS (it has the rules for a signed-out app
 * and for a reference that means nothing), and on a cold start, where the launch screen is up and there is no view to keep.
 * Only a newer tap or the owner going somewhere else cancels it. A session that ends takes it along (`signInFrom`).
 */
export function openTappedPath(path: string, go: (path: string) => void): void {
  waiting?.drop()
  const ref = OPEN.exec(path)?.[1]
  if (!ref || document.querySelector('[data-boot-screen]')) {
    go(path)
    return
  }
  const owner = watchOwner()
  const finish = (to: string) => {
    if (waiting !== tap) return
    const left = tap.left()
    tap.drop()
    if (!left) go(to)
  }
  const timer = setTimeout(() => finish(path), KEEP_VIEW_MS)
  const tap: Tap = {
    path,
    left: owner.left,
    drop: () => {
      clearTimeout(timer)
      owner.stop()
      if (waiting === tap) waiting = null
    },
  }
  waiting = tap
  void resolvePushRef(ref).then((to) => finish(to ?? path))
}

/** The sign-in page has the tap now (`signInFrom`): it must not also move the page while the owner signs in. */
export function dropTap(): void {
  waiting?.drop()
}

/**
 * Where signing in again should lead: the tap still being asked about, else the address the page is really at. The router's
 * own `shown` address lags behind that while the next view loads. The sign-in pages themselves are never a place to return to.
 */
export function signInFrom(shown: string): string {
  if (waiting && !waiting.left()) return waiting.path
  return /^\/(login|enroll|join)(\/|$)/.test(location.pathname) ? shown : address()
}
