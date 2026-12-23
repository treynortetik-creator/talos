// "Update ready": a newer build is out (lib/appUpdate.ts). Once a reload would load it, it reloads by itself, once per new
// version, with nothing to lose: at a cold start, when the page comes back to the front, or on the minute timer after the
// owner has been still for a while (never mid-recording, while a reply plays aloud, mid-typing, mid-send, in a dialog, on a call or in Settings); otherwise one
// line with Reload, shown only once a reload would load the new build.
import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { useStore } from 'zustand'
import {
  askWorkerForUpdate,
  COLD_START_MS,
  checkServerVersion,
  claimAutoReload,
  IDLE_BEFORE_TIMER_RELOAD_MS,
  idleFor,
  LOADED_AT,
  noteActivity,
  noteServerVersion,
  reloadTried,
  reloadWouldHelp,
  safeToReload,
  useAppUpdate,
  VERSION_CHECK_EVERY_MS,
  watchServiceWorker,
} from '../../lib/appUpdate.ts'
import { type TalosClient, useOptionalTalosClient } from '../../lib/client.ts'
import { readingAloud, reloadHolds, unsavedEdits } from '../../lib/reloadHold.ts'
import { Button } from '../../ui/index.ts'
import { useSession } from '../auth/session.ts'
import { useComposerStore } from '../composer/composerStore.ts'
import { hasUnsentDrafts } from './unsentDrafts.ts'

const has = (r: Record<string, unknown>) =>
  Object.values(r).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined))
/** Coming back to the front waits this long before a reload: a tapped notification focuses the window and then posts the
 * thread to open (sw.ts), and a reload started first would load the screen the owner was on. */
export const VISIBLE_RELOAD_DELAY_MS = 1_000
const defaultReload = () => window.location.reload()
/** What counts as the owner using the page (a timer reload waits until none for a while). */
const ACTIVITY = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'keydown',
  'scroll',
  'touchstart',
  'touchmove',
  'wheel',
] as const

type Live = { busy: boolean; path: string; client: TalosClient | null }
/** The safe check, with what is in flight and the drafts kept outside the composer read now (the render's copy of what is in
 * flight can be a beat behind a tap, and a card draft changes without a render here). */
const okNow = ({ busy, path, client }: Live) =>
  safeToReload({
    path,
    busy:
      busy ||
      reloadHolds.getState().holds > 0 ||
      unsavedEdits() ||
      (client !== null && hasUnsentDrafts(client.store.getState())),
  })
/** What every automatic reload asks (the cold start, a late hand-over, the return to the front, the minute timer): the safe check,
 * which refuses while a reply plays (lib/reloadHold.ts mediaPlaying), and not while Drive is reading replies on this device, since
 * between two clips nothing plays yet a reload would end the audio session. The Reload button is the owner's own tap and skips it. */
const quietNow = (l: Live) => okNow(l) && !readingAloud()

export function UpdateReady({
  reload = defaultReload,
  running,
}: {
  reload?: () => void
  /** Tests only: this bundle's version (the build's own otherwise). */
  running?: string
}) {
  const { ready, handedOver, target, cold } = useAppUpdate()
  const holds = useStore(reloadHolds, (s) => s.holds)
  const server = useSession((s) => s.me?.version)
  const held = useComposerStore(
    (s) =>
      has(s.chips) ||
      has(s.picks) ||
      has(s.sendFailure) ||
      has(s.replyTo) ||
      // quotes are never saved to the device, so a reload would lose them
      has(s.quotes) ||
      has(s.dropped) ||
      has(s.prefill),
  )
  // Work in flight (lib/reloadHold.ts): a send or Run being signed or written to this socket and not yet acked, a card answer
  // waiting. A reload now would drop what the page knows about it (the Run's "Sent" line). Rows that only sit in the device's
  // queue (held for an unpinned device, failed for good, waiting for a socket) are kept by the device store and hold nothing.
  const pending = holds > 0
  const busy = held || pending
  // Anything in flight at all gives up the cold-start fast path for good: the reload that was waiting would otherwise fire
  // the moment the ack lands, which is when a Run's line says "Sent", and wipe it a round trip later. It then goes only
  // through the idle paths (the minute timer after the owner has been still, or the next return to the front).
  const flew = useRef(false)
  if (pending) flew.current = true
  useEffect(() => {
    if (reloadHolds.getState().holds > 0) flew.current = true
    return reloadHolds.subscribe((st) => {
      if (st.holds > 0) flew.current = true
    })
  }, [])
  // a tap on Reload while something is in flight waits for it, then reloads
  const [tapped, setTapped] = useState(false)
  const path = useLocation().pathname
  const client = useOptionalTalosClient()
  const live = useRef({ busy, path, client, reload, running })
  live.current = { busy, path, client, reload, running }
  useEffect(() => noteServerVersion(server), [server])
  useEffect(() => {
    watchServiceWorker() // the page-level watcher (register.ts) when it runs; never stopped with this component
  }, [])
  // a page kept open looks for a newer build each time it comes to the front, and every minute while it stays there:
  // a newer worker where there is one, and the relay's version always (the iPhone app has no worker, and /api/me is read
  // at sign-in only)
  useEffect(() => {
    // `timer`: the page stayed in front; a reload then also waits for the owner to have been still for a while
    let waiting: ReturnType<typeof setTimeout> | undefined
    const ask = (timer: boolean) => {
      if (document.visibilityState !== 'visible') return
      askWorkerForUpdate()
      // once the read lands: a newer build reloads at a safe moment, here too, not only on the next return to the front
      // (an app kept in front would otherwise wait for a tap)
      const reloadIfSafe = () => {
        const st = useAppUpdate.getState()
        const l = live.current
        if (st.ready && reloadWouldHelp() && quietNow(l) && claimAutoReload(st.target)) l.reload()
      }
      void checkServerVersion(live.current.running ? { running: live.current.running } : {}).then(() => {
        if (timer) {
          if (idleFor() >= IDLE_BEFORE_TIMER_RELOAD_MS) reloadIfSafe()
          return
        }
        // back to the front: wait a beat too, whatever the read took (it returns at once when read lately or offline), so a
        // tapped notification's thread is handled before the reload (sw.ts); the safe check runs again after the beat
        clearTimeout(waiting)
        waiting = setTimeout(reloadIfSafe, VISIBLE_RELOAD_DELAY_MS)
      })
    }
    const onVisible = () => ask(false)
    const onTick = () => ask(true)
    const active = () => noteActivity()
    document.addEventListener('visibilitychange', onVisible)
    for (const e of ACTIVITY) window.addEventListener(e, active, { passive: true, capture: true })
    const every = setInterval(onTick, VERSION_CHECK_EVERY_MS)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      clearTimeout(waiting)
      for (const e of ACTIVITY) window.removeEventListener(e, active, { capture: true })
      clearInterval(every)
    }
  }, [])
  const seen = useRef({ ready: false, handedOver: false })
  const visibleWait = useRef(false) // came back to the front and the beat before the reload has not run out
  // biome-ignore lint/correctness/useExhaustiveDependencies: handedOver re-arms the attempt once the new worker is in
  useEffect(() => {
    if (!ready) return
    const tryNow = () => {
      const l = live.current
      if (reloadWouldHelp() && quietNow(l) && claimAutoReload(target)) l.reload()
    }
    // The cold start, or the moment a hand-over (or the update itself) came late for an update first seen during it (a slow
    // install after a reboot): never again later in the page's life, and never once anything has been in flight.
    const moment = (handedOver && !seen.current.handedOver) || (ready && !seen.current.ready)
    seen.current = { ready, handedOver }
    if (!flew.current && (Date.now() - LOADED_AT < COLD_START_MS || (cold && handedOver && moment))) tryNow()
    let later: ReturnType<typeof setTimeout> | undefined
    const wait = () => {
      clearTimeout(later)
      later = setTimeout(() => {
        visibleWait.current = false
        tryNow()
      }, VISIBLE_RELOAD_DELAY_MS)
    }
    // a wait begun before this run (the state changed during it) is carried over, not dropped with the old effect
    if (visibleWait.current) wait()
    const onVisible = () => {
      clearTimeout(later)
      visibleWait.current = document.visibilityState === 'visible'
      if (visibleWait.current) wait()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearTimeout(later)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [ready, handedOver, target, cold])
  // before the new worker takes over, a Reload is answered from the old worker's precache and brings back the same build
  // (the loop the owner hit 2026-11-15); and a reload already made toward this version came back here
  useEffect(() => {
    if (tapped && !pending) {
      claimAutoReload(target)
      live.current.reload()
    }
  }, [tapped, pending, target])
  if (!ready || !reloadWouldHelp() || reloadTried(target)) return null
  return (
    <div
      role="status"
      // An open menu or sheet turns off taps on everything outside it and hides it from a screen reader: this is drawn over
      // it, so it must still answer, and `aria-live` is what keeps it readable (Radix leaves live regions alone).
      aria-live="polite"
      data-testid="update-ready"
      style={{ pointerEvents: 'auto' }}
      className="fixed inset-x-3 top-[calc(env(safe-area-inset-top)+0.5rem)] z-50 mx-auto flex max-w-md items-center justify-between gap-3 rounded-xl border border-line bg-surface px-3 py-2 text-sm shadow-lg"
    >
      <span>A new version of Talos is ready.</span>
      {tapped && pending ? (
        <span data-testid="update-waiting">Updating after your message is sent</span>
      ) : (
        <Button
          onClick={() => {
            if (reloadHolds.getState().holds > 0) return setTapped(true)
            claimAutoReload(target)
            live.current.reload()
          }}
          data-testid="update-reload"
          className="min-h-11"
        >
          Reload
        </Button>
      )}
    </div>
  )
}
