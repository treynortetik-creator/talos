// Read state follows the notifications. A thread read here (or on another device, via the relay's read mark) leaves no
// "New reply" in the tray, a card decided anywhere leaves no "Needs you", and the app icon's number follows the open
// cards and unread. sw.ts already closes a banner whose thread is on screen as it arrives; this covers everything that happens after.
//
// Two triggers. A live change (unread going from something to 0, a card leaving pending) closes at once. And every time the
// relay's snapshot arrives (`ready`) the tray is reconciled against it: a phone that slept while the thread was read
// elsewhere never saw the transition (the read mark is not replayed, and the snapshot's 0 equals what it already held), and
// a lookup that failed earlier gets another go.
//
// A "session is waiting on you" banner is the exception: it stays while the wait is on, read or not (the session usually posts
// nothing, so its thread is at 0 all along). The waits come from `workers.status` / `ready.workers_status`.
//
// Two stores of delivered notifications, two keys:
//  * Web push (the service worker): tags are `thread:<id>` and `card:<id>`; closed through the registration.
//  * The iPhone shell (APNs): Apple only sees `thread:general` / `thread:inbox` for the built-in threads and
//    `thread:<opaque ref>` for every other (relay `forApple`), so a named thread is cleared by its ref, which the relay tells a
//    signed-in session. Cards keep `card:<id>`.
//
// The badge is open cards, threads that wait on the owner without one, and unread (`badgeSource`, the same number the iPhone
// icon and the relay's pushes use; owner call O21).
import type { WorkersStatusT } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'
import { appleThreadKey, clearNativeDelivered, nativePushAvailable, retryNativeViewing } from '../../lib/nativePush.ts'
import { useSession } from '../auth/session.ts'
import { badgeSource } from '../native/badge.ts'

type Notif = { tag?: string; data?: { kind?: string } | null; close: () => void }
const FIXED_THREADS = ['general', 'inbox']
type Scope = {
  navigator?: {
    serviceWorker?: { getRegistration?: () => Promise<{ getNotifications?: () => Promise<Notif[]> } | undefined> }
    setAppBadge?: (n?: number) => Promise<void>
    clearAppBadge?: () => Promise<void>
  }
}

/** Closes every shown web-push notification whose tag is in `tags`. Never throws: no service worker is a normal answer. */
export async function closeWebNotifications(tags: readonly string[], scope: unknown = globalThis): Promise<number> {
  if (tags.length === 0) return 0
  try {
    const reg = await (scope as Scope).navigator?.serviceWorker?.getRegistration?.()
    const shown = (await reg?.getNotifications?.()) ?? []
    let closed = 0
    for (const n of shown)
      if (n.tag && tags.includes(n.tag)) {
        n.close()
        closed++
      }
    return closed
  } catch {
    return 0
  }
}

/** Closes every shown web-push notification for which `stale(tag)` says so. Never throws. */
export async function closeWebWhere(
  stale: (tag: string, kind: string | undefined) => boolean,
  scope: unknown = globalThis,
): Promise<number> {
  try {
    const reg = await (scope as Scope).navigator?.serviceWorker?.getRegistration?.()
    const shown = (await reg?.getNotifications?.()) ?? []
    let closed = 0
    for (const n of shown)
      if (n.tag && stale(n.tag, n.data?.kind)) {
        n.close()
        closed++
      }
    return closed
  } catch {
    return 0
  }
}

/** Sets (or clears, at 0) the installed web app's icon number. A browser tab or an engine without the API does nothing. */
export function setWebBadge(count: number, scope: unknown = globalThis): void {
  try {
    const nav = (scope as Scope).navigator
    if (!nav) return
    const done = count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.()
    void Promise.resolve(done).catch(() => {})
  } catch {
    /* a badge must never break the page */
  }
}

export function startReadSync(
  client: TalosClient,
  scope: unknown = globalThis,
  now: () => number = Date.now,
  keyFor: typeof appleThreadKey = appleThreadKey,
  retryViewing: (scope: unknown) => void = retryNativeViewing,
): () => void {
  const live = () => useSession.getState().status === 'authed'
  let prevUnread = client.store.getState().unread
  let prevCards = client.store.getState().cards
  let pending = new Set(prevCards.filter((c) => c.state === 'pending').map((c) => c.id))
  let decided = new Set(prevCards.filter((c) => c.state !== 'pending').map((c) => c.id))
  let lastBadge = -1
  let prevReady = client.store.getState().readySeq

  // The threads whose session waits on the owner, by the last picture heard (kept while the Mac is away: the iPhone's tray
  // cannot be listed, so this is all that holds its copy). `current`: that picture is the latest word, so a wait not in it is over.
  let waiting: { threads: string[]; main: boolean } = { threads: [], main: false }
  let current = false
  const heard = (w: WorkersStatusT | undefined) => {
    current = w?.supervisor_online === true
    if (!w?.supervisor_online) return
    waiting = { threads: w.threads.filter((t) => t.needs_you).map((t) => t.thread_id), main: !!w.main_needs_you }
  }
  const isWaiting = (t: string) =>
    waiting.threads.includes(t) || (waiting.main && t === (client.store.getState().config?.default_thread ?? 'general'))
  // A thread's tag is shared by its replies and its session's wait; only the wait is a `card` kind push. It goes once read
  // and known to be over.
  const staleThread = (tag: string, kind: string | undefined) =>
    kind !== 'card' || (current && !isWaiting(tag.slice(7)))

  const clear = (threads: string[], cards: string[], nativeOnly = false) => {
    if (!live() || (threads.length === 0 && cards.length === 0)) return
    const cardTags = cards.map((id) => `card:${id}`)
    const threadTags = threads.map((t) => `thread:${t}`)
    if (!nativeOnly)
      void closeWebWhere(
        (tag, kind) => cardTags.includes(tag) || (threadTags.includes(tag) && staleThread(tag, kind)),
        scope,
      )
    if (!nativePushAvailable(scope)) return
    // the iPhone's copies are keyed by what Apple saw; a thread whose key cannot be learned is skipped, not guessed
    // `ready` reaches the store before the frame listeners, so the waits are read after the lookups, not before
    void Promise.all(threads.map(async (t) => ({ t, key: await keyFor(t) }))).then((found) => {
      // The lookup is async: a reply may have arrived (or the session ended) meanwhile. Clear only what is still read.
      if (!live()) return
      const unreadNow = client.store.getState().unread
      const keys = found.filter((f) => !isWaiting(f.t) && (unreadNow[f.t] ?? 0) === 0).map((f) => f.key)
      const tags = [...keys.filter((k): k is string => k !== null).map((k) => `thread:${k}`), ...cardTags]
      clearNativeDelivered(tags, scope)
    })
  }

  // The relay's snapshot is the truth about what is read and what is pending: anything in the tray it contradicts goes.
  const reconcile = (s: ReturnType<TalosClient['store']['getState']>) => {
    if (!live()) return
    const unread = (t: string) => s.unread[t] ?? 0
    const pendingNow = new Set(s.cards.filter((c) => c.state === 'pending').map((c) => c.id))
    void closeWebWhere((tag, kind) => {
      if (tag.startsWith('thread:')) return unread(tag.slice(7)) === 0 && staleThread(tag, kind)
      if (tag.startsWith('card:')) return !pendingNow.has(tag.slice(5))
      return false
    }, scope)
    // The iPhone's tray cannot be listed, so ask for every thread that is read (the keys are cached after the first answer).
    const ids = new Set([...FIXED_THREADS, ...s.threads.map((t) => t.id), ...Object.keys(s.unread)])
    clear([...ids].filter((t) => unread(t) === 0).slice(0, 50), [], true)
    retryViewing(scope)
  }

  const sync = () => {
    const s = client.store.getState()
    const status = useSession.getState().status
    let read: string[] = []
    let resolved: string[] = []
    if (s.unread !== prevUnread) {
      read = Object.keys(prevUnread).filter((t) => (prevUnread[t] ?? 0) > 0 && (s.unread[t] ?? 0) === 0)
      prevUnread = s.unread
    }
    if (s.cards !== prevCards) {
      prevCards = s.cards
      const nowPending = new Set(s.cards.filter((c) => c.state === 'pending').map((c) => c.id))
      const nowDecided = new Set(s.cards.filter((c) => c.state !== 'pending').map((c) => c.id))
      // A card made and decided while this device was away arrives already decided, never seen pending: its banner goes too.
      resolved = [...new Set([...pending, ...nowDecided].filter((id) => !nowPending.has(id) && !decided.has(id)))]
      pending = nowPending
      decided = nowDecided
    }
    clear(read, resolved)
    if (s.readySeq !== prevReady) {
      prevReady = s.readySeq
      if (s.readySeq !== undefined) reconcile(s)
      // the service worker sets the icon from each push while the page sleeps: after a fresh snapshot, set it again
      lastBadge = -1
    }
    // Only signed out clears. While the session is still loading, or the socket has not yet answered with the relay's
    // snapshot, the card list is empty rather than known: leave the icon alone, so opening the app never wipes a right number.
    if (status === 'anon') {
      setBadge(0)
      return
    }
    if (status !== 'authed' || s.connection !== 'online' || s.readySeq === undefined) return
    const count = source.count(now() + (s.clockOffset ?? 0))
    if (count !== undefined) setBadge(count)
  }
  const source = badgeSource(client, () => sync())

  const setBadge = (badge: number) => {
    if (badge !== lastBadge) {
      lastBadge = badge
      setWebBadge(badge, scope)
    }
  }

  // Coming back to the front, send the number again whatever it was: a push may have set the icon meanwhile (the iPhone twin,
  // features/native/badge.ts, does the same).
  const onVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    lastBadge = -1
    sync()
  }
  const offReady = client.onFrame?.('ready', (f) => heard(f.workers_status))
  const offWorkers = client.onFrame?.('workers.status', (f) => heard(f.status))
  sync()
  const offStore = client.store.subscribe(sync)
  const offSession = useSession.subscribe(sync)
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
  return () => {
    source.stop()
    offReady?.()
    offWorkers?.()
    offStore()
    offSession()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
  }
}
