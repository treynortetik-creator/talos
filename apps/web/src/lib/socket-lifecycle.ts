// The page coming and going: online/offline, the app back in front or focused (the socket probe), and the activity report.
import { newId, newUlid } from '@talos-app/protocol'
import { openThreads } from '../features/threads/liveReply.ts'
import { NoAnswerError } from './client.ts'
import { armRace, discardCandidate, linkLooksAlive, openOn } from './socket-candidate.ts'
import {
  ACTIVITY_REPORT_MS,
  ASK_WHOLE_MS,
  EAGER_DIAL_MS,
  RESUME_RACE_AFTER_MS,
  SEND_PROBE_FRESH_MS,
} from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import { netKey } from './socket-network.ts'

export function createSocketLifecycle(c: SocketCtx) {
  const { isVisible, meta, now, set, setMeta } = c

  function onOnline() {
    setMeta({ networkOffline: false })
    probeSocket('online')
  }
  /**
   * The connection moved (wifi to cellular, say): the old link is likely dead. Only a change of the kind of connection counts;
   * the quality estimate moves all day on cellular, and a ping each time would keep the radio awake. Where the browser has no
   * network information this never runs.
   */
  function onNetworkChange() {
    if (c.outbox.some((e) => e.files)) void c.flushOutbox()
    const key = netKey()
    if (key === c.netKey) return
    c.netKey = key
    c.overHttps = false // another network may let the WebSocket through
    if (c.ws && c.ready && !c.closed) probeSocket('online')
  }
  /** The native shell came back to the front (Capacitor's `resume`): the same as the page coming back. */
  function onResume() {
    if (isVisible()) probeSocket('back', awayMs())
  }
  /**
   * The owner just sent something. If nothing has answered for longer than SEND_PROBE_FRESH_MS, the link may be dead and the
   * words with it: probe it now, so a dead one is replaced and the words go out again on the new one, not after the next ping
   * (up to 25 s on a phone). A link that answered lately is left alone.
   */
  function noteOwnerSend() {
    if (c.closed || !c.ws || !c.ready) return
    if (now() - c.lastPong <= SEND_PROBE_FRESH_MS) return
    probeSocket('send')
  }
  function onOffline() {
    setMeta({ networkOffline: true })
    c.overHttps = false // it may come back as another network
    set(() => ({ connection: 'offline' }))
    // Close the zombie socket so sends queue now instead of claiming "sent" until the ping times out.
    if (c.retryTimer) clearTimeout(c.retryTimer)
    c.retryTimer = null
    c.clearLinkTimers()
    const s = c.ws
    c.ws = null
    c.ready = false
    c.stopPing()
    c.rejectAllPending(new NoAnswerError('internal', 'Offline'))
    // Left open while inbox changes sent on it wait for their answer (a closing socket drops every frame); its grace
    // ends the wait if the network is really gone.
    if (!c.inboxLetGo(s))
      try {
        s?.close()
      } catch {}
  }
  function onVisibility() {
    c.lastReportAt = now()
    c.lastPointer = null // the first pointermove after coming back only records where the cursor is
    c.send({ type: 'visibility', state: isVisible() ? 'visible' : 'hidden' })
    tellOpen()
    if (!isVisible()) c.hiddenAt ??= now()
    if (!isVisible() || c.closed) return
    probeSocket('back', awayMs())
  }
  /** Hidden, it waits: the relay sends a hidden page nothing, and coming back calls this again. */
  function tellOpen() {
    if (!c.ws || !c.ready || !isVisible()) return
    const open = openOn(c.ws)
    if (open.join() === c.toldOpen.get(c.ws)) return
    c.toldOpen.set(c.ws, open.join())
    c.send({ type: 'visibility', state: 'visible', open })
  }
  let askedWholeAt = Number.NEGATIVE_INFINITY
  /** The same list again is the ask (relay core/hub-app-frames.ts): the Mac sends the whole text next. */
  function askWhole(thread: string) {
    if (!c.ws || !c.ready || !isVisible() || !openThreads().includes(thread)) return
    if (now() - askedWholeAt < ASK_WHOLE_MS) return
    askedWholeAt = now()
    c.send({ type: 'visibility', state: 'visible', open: openOn(c.ws) })
  }
  function onFocus() {
    if (isVisible()) probeSocket('back', awayMs())
  }
  /** A page restored from the back-forward cache: its socket was frozen with it. A first load is not one. */
  function onPageShow(e?: Event) {
    if ((e as PageTransitionEvent | undefined)?.persisted) probeSocket('back', awayMs())
  }
  /** How long the page was hidden until now; read once, so the events of one return do not each count it. The network watch hears it here too. */
  function awayMs(): number {
    const at = c.hiddenAt
    c.hiddenAt = null
    const away = at === null ? 0 : now() - at
    c.blocked.back(away)
    return away
  }

  /**
   * The page came back (online, to the front, focused, restored from the cache): find out whether the link still works, and
   * replace it only if not. A healthy socket is left exactly as it is: no new socket, nothing rejected, nothing written again.
   * A phone that slept can hold a dead socket until the next ping (a few seconds), so ask now, and if the pong with this ask's
   * nonce is not back within wakeProbeMs (WAKE_PROBE_MS), let go of it and dial at once. Events that arrive together share one probe.
   */
  function probeSocket(reason: 'online' | 'back' | 'send', awayFor = 0) {
    if (c.closed) return
    if (reason === 'back' && awayFor >= RESUME_RACE_AFTER_MS) c.pendingUpload?.controller.abort()
    if (reason !== 'send' && c.outbox.some((e) => e.files)) void c.flushOutbox()
    const sock = c.ws
    if (!sock) {
      // A session that was refused stays stopped: coming back must not start new refused attempts.
      if (meta.getState().authFailed) return
      // A retry is already scheduled: focus and visibility events (they come by the dozen in a bad hour) dial at once only
      // every EAGER_DIAL_MS, so an outage gets no dial storm and no /api/me storm. The network coming back always dials.
      if (reason === 'back' && c.retryTimer && now() - c.lastEagerDialAt < EAGER_DIAL_MS) return
      c.lastEagerDialAt = now()
      if (c.retryTimer) clearTimeout(c.retryTimer)
      c.retryTimer = null
      c.connect() // the wait is cut short; the backoff step is kept (only a link that lasts STABLE_MS starts it over)
      return
    }
    const slept = awayFor >= RESUME_RACE_AFTER_MS && now() - c.probeBeganAt >= awayFor
    if (c.wakeTimer && slept && sock.readyState === c.WS?.OPEN) {
      // Asked before the phone was locked again: that probe, and the socket dialled beside it, slept too. Ask anew. A closing
      // socket can't be asked: its probe stays, so there is still something to end the wait.
      clearTimeout(c.wakeTimer)
      c.wakeTimer = null
      if (c.raceTimer) clearTimeout(c.raceTimer)
      c.raceTimer = null
      discardCandidate(c)
    }
    if (c.wakeTimer) {
      // A probe of this socket is already out (an 'online' that came first must not swallow the long absence that follows).
      if (reason !== 'back' || awayFor >= RESUME_RACE_AFTER_MS) armRace(c, sock, awayFor)
      return
    }
    const state = sock.readyState
    // Closing: its real close is on the way, with its code (a 4401 or 4403 must still stop the session). Not ours to cut short.
    if (state === c.WS?.CLOSING || state === c.WS?.CLOSED) return
    if (!c.ready) {
      // Still dialling. It carries nothing, so replacing it loses nothing, but a slow handshake is not a dead one: a trigger
      // may replace a connecting dial only after DIAL_GIVE_UP_MS. An open socket waiting for `ready` is not cut by a short look
      // away: the dial's own timer (HANDSHAKE_GIVE_UP_MS) ends it. After a long absence it may be: that timer slept as well.
      if (state === c.WS?.OPEN && reason === 'back' && awayFor < RESUME_RACE_AFTER_MS) return
      if (now() - c.dialAt >= c.dialGiveUpMs) replaceSocket(sock)
      return
    }
    const nonce = newId('m').slice(2, 14)
    try {
      sock.send(JSON.stringify({ v: 1, id: newUlid(), ts: new Date(now()).toISOString(), type: 'ping', nonce }))
    } catch {
      replaceSocket(sock) // it cannot even carry the ask: dead, never read as fine
      return
    }
    c.probeNonce = nonce
    const began = now()
    c.probeBeganAt = began
    c.wakeTimer = setTimeout(() => {
      c.wakeTimer = null
      c.probeNonce = null
      if (c.ws !== sock) return // it closed, or was replaced, meanwhile: nothing left to decide
      // No pong is not death: a link that is moving data works (linkLooksAlive); the keepalive judges it later.
      if (linkLooksAlive(c, sock)) return
      replaceSocket(sock)
    }, c.wakeProbeMs)
    // Back after a long absence: a socket that died asleep says nothing for the whole probe window, so if the pong is not back
    // within the grace a second socket is dialled, and whichever proves the link first stays (the pong, or its `ready`).
    // After a send or a network change the same race runs: the link is as likely dead there.
    if (reason !== 'back' || awayFor >= RESUME_RACE_AFTER_MS) armRace(c, sock, awayFor)
  }

  /**
   * Lets go of a socket that no longer answers and dials a new one now, the way a person's Retry does: the socket is not
   * "closed" (no drop is logged, the backoff step does not grow, nothing flashes "unreachable"), it is replaced.
   */
  function replaceSocket(sock: WebSocket) {
    if (c.ws !== sock || c.closed) return
    c.client.reconnect()
  }
  /**
   * Pointer, key, touch or wheel while the screen is showing: tell the relay someone is here (at most once per
   * ACTIVITY_REPORT_MS). A pointermove counts only when the pointer really moved on the screen: one at the same spot is the
   * page reflowing under a still cursor, and counting it would keep an owner who walked away "here", so the relay would
   * hold the push. The first pointermove (after load, or after the page was hidden) only records where the cursor is.
   */
  function onActivity(e?: Event) {
    if (e?.type === 'pointermove') {
      const p = e as PointerEvent
      const last = c.lastPointer
      c.lastPointer = { x: p.screenX, y: p.screenY }
      // under a sub-pixel: zoom and display scaling can make the same spot fractional
      if (!last || (Math.abs(last.x - p.screenX) < 1 && Math.abs(last.y - p.screenY) < 1)) return
    }
    if (!isVisible() || now() - c.lastReportAt < ACTIVITY_REPORT_MS) return
    // Only the presence frame: the wake probe in onVisibility is for coming back to the front, not for every tap.
    c.lastReportAt = now()
    c.send({ type: 'visibility', state: 'visible' })
  }

  c.onActivity = onActivity
  c.tellOpen = tellOpen
  c.askWhole = askWhole
  c.onNetworkChange = onNetworkChange
  c.onResume = onResume
  c.noteOwnerSend = noteOwnerSend
  c.onFocus = onFocus
  c.onPageShow = onPageShow
  c.onOffline = onOffline
  c.onOnline = onOnline
  c.onVisibility = onVisibility
}
