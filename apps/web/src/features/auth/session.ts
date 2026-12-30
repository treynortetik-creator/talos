// Who is signed in. `GET /api/me` answers 401 when there is no session.

import type { RouteRes } from '@talos-app/protocol'
import { create } from 'zustand'
import { createHttp, endReasonOf, HttpError, sessionOver } from '../../lib/http.ts'
import { forgetMacAppFeatures } from '../../lib/macAppFeatures.ts'
import { clearNativeFollow } from '../../lib/nativeFollow.ts'
import { clearNativeGrant } from '../../lib/nativePush.ts'
import { clearNativeWidgets } from '../../lib/nativeWidgets.ts'
import { serverHintAt } from '../../lib/serverOutage.ts'
import { EMPTY_WAIT_MS, type Storage } from '../../lib/storage.ts'
import { keepsUnsent, sharesStorage } from '../../lib/unsent.ts'
import { stopUploadRetries } from '../../lib/uploadStall.ts'
import { resetAgentDraft } from '../agent-config/draftStore.ts'
import { forgetBell, resetBell } from '../bell/store.ts'
import { forgetChat } from '../bugreport/fromChat.ts'
import { resetAnswerDrafts } from '../cards/answerDrafts.ts'
import { resetEditDrafts } from '../cards/editDrafts.ts'
import { resetComposer } from '../composer/composerStore.ts'
import { forgetSnoozes } from '../home/snooze.ts'
import { clearOpens } from '../palette/opensKey.ts'
import { forgetNativeChoices } from '../pwa/nativeChoice.ts'
import { resetListSearches } from '../search/listSearch.ts'
import { clearRecent } from '../search/logic.ts'
import { resetSearchEntries } from '../search/searchEntry.ts'
import { forgetSearchTab } from '../search/ThreadSearchPanel.tsx'
import { idbPendingStore } from '../share/shareTarget.ts'
import { RECENT_KEY } from '../thread-sessions/folders.ts'
import { audioPlayer } from '../threads/audioPlayer.ts'
import { useLiveReply } from '../threads/liveReply.ts'
import { forgetPictureSizes } from '../threads/pictureSizes.ts'
import { useQuietLines } from '../threads/quietLines.ts'
import { resetSpeak } from '../threads/speak.ts'
import { clearThreadDescriptions } from '../threads/threadMeta.ts'
import { resetWidgets } from '../widgets/widgetsStore.ts'

export type Me = RouteRes<'me'> & { vapid_public_key?: string }

export type SessionState = {
  status: 'loading' | 'anon' | 'authed' | 'error'
  me: Me | null
  /** True when `me` is the cached copy because /api/me could not be reached (offline or the server is down). */
  offline: boolean
  serverHintAt?: number | undefined
  /** Goes up when a good answer needs the client started (again), not when it confirms the saved identity. */
  starts: number
  /**
   * Re-reads /api/me. With a `storage`, the last good answer is kept, opens the app at once while the server is asked,
   * and is used when the network is down. `stopClient` runs before the 401 wipe so nothing can write the cache back.
   */
  refresh(storage?: Storage, stopClient?: (opts: { keepQueue: boolean }) => void): Promise<SessionState['status']>
  setAnon(): void
}

const http = createHttp()

// Everything the app keeps about the owner's conversations. NOT 'keys': the device key is what lets a signed-out device
// sign back in without a new pairing (audit D2), so only a revoke removes it.
const PRIVATE_STORES = ['cache', 'drafts', 'outbox', 'blobs', 'schedules', 'problems'] as const
/**
 * Queued messages. Kept when a session only ran out of time (the relay says `expired`), sent after the owner
 * signs back in. They are stored as they are in the app's browser storage (IndexedDB): the signed message text, NOT encrypted by Talos, readable by anything that can read this browser's storage on the device. Sign-out, revoke
 * and every other session end remove them, and so does "Discard" on the sign-in page.
 */
// Problem reports waiting to be sent follow the same rule: they may hold a screenshot the owner added.
const UNSENT_STORES: readonly string[] = ['outbox', 'blobs', 'problems']

const WIPE_PENDING = 'talos-app:wipe-pending'
const ls = (): globalThis.Storage | null => {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}
/**
 * A wipe that did not finish. It is written before the wipe starts and removed only when it succeeded, so a failed clear
 * (or a page that died halfway) is retried at the next open instead of being forgotten. 'all' = sign-out or revoke;
 * 'keep' = a session that ran out of time (the queue stays).
 */
export function pendingWipe(): 'all' | 'keep' | null {
  try {
    const v = ls()?.getItem(WIPE_PENDING)
    return v === 'all' || v === 'keep' ? v : null
  } catch {
    return null
  }
}
/** Runs the wipe that was left unfinished. True when there is nothing left to do. */
export async function retryPendingWipe(storage: Storage): Promise<boolean> {
  const mode = pendingWipe()
  if (!mode) return true
  try {
    await clearLocalData(storage, { keepUnsent: mode === 'keep' })
    return true
  } catch {
    return false
  }
}

/**
 * What only this tab holds in memory: playing audio, read-aloud asks, an unsaved Settings > Agent draft, unsent card
 * edits and card answers, and what the
 * composer kept: words of a send that failed, a prefill, dropped files, attachments. It runs on every session end, because
 * nothing else can reach it: no queue removal, Discard or sign-out in another tab empties a tab's memory, so anything left
 * could go out later under a different device key or after the owner signed out elsewhere. Each is tried even if another
 * fails; the first failure is thrown afterwards.
 */
function resetTabMemory(): void {
  let failure: unknown
  // Audio keeps playing across routes now (D37): a signed-out phone must go quiet, and what was listened to goes with the chats.
  // Read aloud: asks still going to the Mac stop, and the notes and failures it kept for the previous owner's messages go.
  for (const reset of [
    () => audioPlayer.resetForSignOut(),
    resetSpeak,
    resetAgentDraft,
    resetEditDrafts,
    resetAnswerDrafts,
    resetComposer,
    stopUploadRetries,
    resetSearchEntries,
    resetListSearches,
    resetBell,
    resetWidgets,
    forgetChat,
  ]) {
    try {
      reset()
    } catch (e) {
      failure ??= e
    }
  }
  if (failure) throw failure
}

/**
 * Empties the cached threads, drafts, queued messages, any leftover recordings and the remembered identity. Run on sign-out and on
 * revoke, so a signed-out phone or browser does not keep the owner's chats (audit D21). A session that merely expired
 * passes `keepUnsent` and keeps the queued messages. Every store is tried even if one fails; the first
 * failure is thrown afterwards so a caller never reports a clean wipe that was not, and the wipe is marked unfinished
 * (see `pendingWipe`) until a later run succeeds.
 */
export async function clearLocalData(storage: Storage, opts: { keepUnsent?: boolean } = {}): Promise<void> {
  let failure: unknown
  const mode = opts.keepUnsent ? 'keep' : 'all'
  try {
    if (pendingWipe() !== 'all') ls()?.setItem(WIPE_PENDING, mode)
  } catch {}
  try {
    resetTabMemory()
  } catch (e) {
    failure ??= e
  }
  // An expired session keeps what the owner already sent but nothing has delivered yet; sign-out and revoke never do.
  const names = PRIVATE_STORES.filter((name) => !(opts.keepUnsent && UNSENT_STORES.includes(name)))
  const work = storage.empty ? [storage.empty(names)] : names.map(async (name) => storage.clear(name))
  for (const r of await Promise.allSettled(work)) if (r.status === 'rejected') failure ??= r.reason
  // A share still waiting from the share sheet (files included) lives in the worker's own database, outside the stores above.
  // An expired session keeps it, like the other unsent material; sign-out and revoke never do.
  if (!opts.keepUnsent && typeof indexedDB !== 'undefined') {
    try {
      // past the limit it goes on by itself: a share is shown only by its own random link, and is gone after a day anyway
      await Promise.race([idbPendingStore().clear(), new Promise((r) => setTimeout(r, EMPTY_WAIT_MS))])
    } catch (e) {
      failure ??= e
    }
  }
  // Typed searches, the palette's opened threads and local thread notes live in localStorage, not the stores above.
  clearRecent()
  forgetSearchTab()
  clearOpens()
  clearThreadDescriptions()
  forgetPictureSizes()
  // Mac folder paths from the thread-session picker are the owner's private data too.
  try {
    ls()?.removeItem(RECENT_KEY)
  } catch {}
  if (!opts.keepUnsent) {
    forgetSnoozes() // an expired session is the same owner's: a snooze not sent yet still goes out
    forgetBell()
  }
  forgetMacAppFeatures() // what this pairing's Mac app can do says nothing about the next one's
  useQuietLines.getState().clear() // pane text held in memory for a notice
  useLiveReply.getState().clear() // a reply that was being written
  // The notification keys and grant live in the iPhone Keychain, outside page storage: a signed-out phone must not keep them.
  void clearNativeGrant()
  void clearNativeWidgets() // ...nor may its Home Screen keep the owner's lists
  void clearNativeFollow() // the Lock Screen box ends on this phone at once, and its mark is deleted
  // ...and the page's record of what the owner chose: applied text ends, and a real sign-out also clears the owner's decision, so the next person to pair this phone gets the
  // default (words on) at their Turn on tap. An expired session (`keepUnsent`) keeps the decision: the same owner is coming back. The server's copy of the grant is taken back on the
  // next open (`reconcileGrant`).
  forgetNativeChoices({ keepDecision: opts.keepUnsent === true })
  if (failure) throw failure
  try {
    // A 'keep' wipe finishing does not finish an 'all' wipe that was still owed.
    if (mode === 'all' || pendingWipe() !== 'all') ls()?.removeItem(WIPE_PENDING)
  } catch {}
}

/**
 * What to empty when a session ends, by the reason the relay gave. A tab whose device key the owner has since replaced
 * (`device_changed`), or whose session this browser has just signed in over (`signed_in_again`), shares the browser's
 * storage with the tab that did it: the chats, drafts and schedules in it are that tab's, so only this tab's memory is
 * reset. Every other end empties the stores too (see `clearLocalData`).
 */
export async function clearAfterSessionEnd(storage: Storage, reason: string | null): Promise<void> {
  if (sharesStorage(reason)) return resetTabMemory()
  await clearLocalData(storage, { keepUnsent: keepsUnsent(reason) })
}

const ME_KEY = 'me'
/** How long /api/me, and then the cached identity read, may take before the start counts them as unreachable. */
export const ME_WAIT_MS = 8000

/** The numbers of the newest ask and of the newest one answered (a sign-out counts as one): older ones are late. */
let asked = 0
let settled = 0
/** The saved identity the app opened on before the server answered. */
let openedOn: Me | null = null
const confirms = (was: Me | null, me: Me) =>
  was !== null && was === openedOn && me.device_pinned && me.device_id === was.device_id

export const useSession = create<SessionState>((set, get) => ({
  status: 'loading',
  me: null,
  offline: false,
  starts: 0,
  async refresh(storage, stopClient) {
    const mine = ++asked
    let ended = false
    const over = (body: unknown): 'anon' | 'authed' => {
      // Only a newer good answer (signed in since) outweighs a late no. After a sign-out it still wipes.
      if (mine < settled && get().status === 'authed') return 'authed'
      settled = Math.max(settled, mine)
      ended = true
      // Only a session that ran out of time keeps the queue; a revoke, a sign-out or a reason nobody gave wipes it.
      const reason = endReasonOf(body)
      const keep = keepsUnsent(reason)
      // Stop the socket client first: it keeps a debounced snapshot timer and flushes on pagehide, and either would
      // write the chats back into the cache this wipe is about to empty.
      try {
        stopClient?.({ keepQueue: keep })
      } catch {}
      set({ status: 'anon', me: null, offline: false })
      // A 401 at open (idle expiry, sign-out from another device, the Mac revoking this one) happens before any socket
      // exists, so the socket-side wipe never runs: empty the chats cached on this device here (audit D21).
      if (storage) void clearAfterSessionEnd(storage, reason).catch(() => {})
      return 'anon'
    }
    // Beside the ask, so a storage that never answers holds nothing up. An unpaired device waits for the server, which
    // sends it to sign in or to pair; so does one with a wipe still owed.
    if (storage && get().status === 'loading')
      void storage.get<Me>('cache', ME_KEY).then(
        (last) => {
          if (!last?.device_pinned || pendingWipe() || get().status !== 'loading') return
          // A saved version may be older than this build: it would announce an update that is already in.
          openedOn = { ...last, version: '' }
          set({ status: 'authed', me: openedOn, offline: false })
        },
        () => {},
      )
    const ask = http.get<Me>('/api/me')
    try {
      // A captive or half-dead network can leave the request hanging: treat ME_WAIT_MS as "unreachable".
      const me = await Promise.race([
        ask,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ME_WAIT_MS)),
      ])
      if (mine < settled) return get().status
      settled = mine
      set((s) => ({ status: 'authed', me, offline: false, starts: s.starts + (confirms(s.me, me) ? 0 : 1) }))
      // not during a sign-out: the wipe under way must not be followed by the identity it removed
      if (!pendingWipe()) void storage?.put('cache', ME_KEY, me).catch(() => {})
      return 'authed'
    } catch (e) {
      if (e instanceof HttpError && sessionOver(e.status, e.body)) return over(e.body)
      // A no that comes after the wait still ends the session: the chats must not open again at the next start.
      ask.catch((late) => {
        if (late instanceof HttpError && sessionOver(late.status, late.body)) over(late.body)
      })
      // Not a sign-out: the network or the server is down, or a proxy answered in the relay's place. Open the app on the last
      // good identity so the shell, the cached threads and the composer (outbox) work; the socket client reconnects when the
      // network is back.
      // A storage that never answers must not hold the splash for ever: past the same limit it counts as having nothing cached.
      const cached = await Promise.race([
        storage?.get<Me>('cache', ME_KEY).catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(resolve, ME_WAIT_MS)),
      ])
      if (ended || mine < settled) return get().status // a no came while the saved identity was read
      if (cached) {
        set({ status: 'authed', me: cached, offline: true })
        return 'authed'
      }
      const previous = get().status === 'error' ? get().serverHintAt : undefined
      set({
        status: 'error',
        offline: true,
        serverHintAt: serverHintAt(e, globalThis.navigator?.onLine === true, Date.now(), previous),
      })
      return 'error'
    }
  },
  setAnon() {
    settled = ++asked
    set({ status: 'anon', me: null, offline: false })
  },
}))
