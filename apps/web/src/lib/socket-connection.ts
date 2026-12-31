// The WebSocket: connect, hello/ready, ping and pong, reconnect backoff, the session probe, and the wire send
// helper.
import { newId, newUlid, parseFrame, WS_CLOSE } from '@talos-app/protocol'
import { NoAnswerError } from './client.ts'
import { doneOnReady } from './endNeedsYou.ts'
import { HttpsSocket } from './https-socket.ts'
import { releaseAllAcks } from './reloadHold.ts'
import { createBlockedWatch } from './socket-blocked.ts'
import {
  adoptCandidate,
  armRace,
  detachCandidate,
  discardCandidate,
  forgetCandidate,
  promoteCandidate,
  sendHello,
  startCandidate,
} from './socket-candidate.ts'
import { MAX_CLOCK_OFFSET_MS, RESUME_RACE_AFTER_MS } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import { probeSession, scheduleReconnect } from './socket-retry.ts'
import { armStable } from './socket-stable.ts'
import { unknownOfFrame, unknownOfOpenCards, unknownOfParsed, unknownOfReady } from './unknownFrames.ts'

/** Why the link drops, for the console (owner, 2026-11-15): every close with its code and reason, counted for this page. */
const drops = { count: 0, codes: {} as Record<number, number>, since: Date.now() }
function noteDrop(code: number, reason: string, wasReady: boolean) {
  drops.count += 1
  drops.codes[code] = (drops.codes[code] ?? 0) + 1
  const mins = Math.max(1, Math.round((Date.now() - drops.since) / 60_000))
  console.info(
    `[talos] relay link closed: code ${code}${reason ? ` (${reason})` : ''}${wasReady ? '' : ', before it was ready'}; ${drops.count} drop(s) in ${mins} min`,
    drops.codes,
  )
  ;(globalThis as { __talosDrops?: typeof drops }).__talosDrops = drops
}

/** The close code this client logs for a dial it gave up on (the relay's own 4408 is its handshake limit; 4000 is the keepalive's). */
const DIAL_TIMEOUT_CODE = 4001

/** How long after a 1012 close the client keeps retrying on the short delay before the normal backoff resumes. */
const RESTART_WINDOW_MS = 30_000

/** While the link runs over HTTPS, a WebSocket is tried beside it this often: it takes over as soon as one opens. */
const TRY_SOCKET_MS = 60_000

function wsUrl(c: SocketCtx): string {
  if (c.opts.wsUrl) return c.opts.wsUrl
  const l = location
  return `${l.protocol === 'https:' ? 'wss:' : 'ws:'}//${l.host}/ws`
}

/** HTTPS got no link either (not while the relay restarts): the next dial is a WebSocket again. Only those tell the watch about the network. */
function dialFailed(c: SocketCtx, overHttps: boolean, code: number) {
  if (!overHttps) c.blocked.dialFailed(code)
  else if (c.now() >= c.restartUntil) c.overHttps = false
}

function endProbe(c: SocketCtx) {
  if (c.raceTimer) clearTimeout(c.raceTimer)
  c.raceTimer = null
  if (c.wakeTimer) clearTimeout(c.wakeTimer)
  c.wakeTimer = null
  c.probeNonce = null
}

/** The probe, the handshake timer and the stable timer belong to one socket: they end when it does (it closed, was replaced, went offline, or the client closed). */
function clearLinkTimers(c: SocketCtx) {
  endProbe(c)
  discardCandidate(c)
  if (c.dialTimer) clearTimeout(c.dialTimer)
  c.dialTimer = null
  if (c.stableTimer) clearTimeout(c.stableTimer)
  c.stableTimer = null
  if (c.socketTimer) clearInterval(c.socketTimer)
  c.socketTimer = null
}

function stopPing(c: SocketCtx) {
  if (c.pingTimer) clearInterval(c.pingTimer)
  c.pingTimer = null
}

function rejectAllPending(c: SocketCtx, err: Error) {
  for (const [id, p] of c.pending) {
    clearTimeout(p.timer)
    p.reject(err)
    c.pending.delete(id)
  }
}

export function createSocketConnection(c: SocketCtx) {
  const { WS, isOnline, now, pending, set, setMeta, store } = c

  const canSend = () => c.ws?.readyState === WS?.OPEN && c.ready

  // ---- sockets -------------------------------------------------------------------------------------------------
  function send(fields: Record<string, unknown>) {
    if (!canSend()) return
    c.ws?.send(JSON.stringify({ v: 1, id: newUlid(), ts: new Date(now()).toISOString(), ...fields }))
  }

  /** `candidate`: dial beside the live socket (the resume race), which stays current until this one's `ready` beats its probe. */
  function connect(candidate = false) {
    if (c.closed || c.asking || !WS || !c.key) return
    if (candidate ? c.cand || !c.ws || !c.ready : c.ws) return
    if (!isOnline()) {
      if (candidate) return
      set(() => ({ connection: 'offline' }))
      setMeta({ networkOffline: true })
      return
    }
    if (!candidate) {
      setMeta({ networkOffline: false, retryAt: null })
      set(() => ({ connection: 'connecting' }))
    }
    // A candidate is always a WebSocket: beside a link over HTTPS it is the way back to the live connection.
    const overHttps = !candidate && c.overHttps
    const sock = overHttps ? (new HttpsSocket(c.http) as unknown as WebSocket) : new WS(wsUrl(c))
    if (candidate) {
      startCandidate(c, sock)
    } else {
      c.ws = sock
      c.ready = false
      c.dialAt = now()
      // The handshake timer: from here until `ready`, whether the socket is still connecting or open and waiting. A dial that
      // hangs gets no close event from the browser for minutes; the bridge has the same rule (relay-client.ts).
      c.dialTimer = setTimeout(() => {
        c.dialTimer = null
        if (c.closed || c.ws !== sock || c.ready) return
        // Already closing: the server's own close (a 4401 or 4403 must still stop the session) is on its way and wins.
        if (sock.readyState === WS?.CLOSING || sock.readyState === WS?.CLOSED) return
        giveUpOn(sock, DIAL_TIMEOUT_CODE, 'no handshake', false)
      }, c.handshakeGiveUpMs)
    }
    sock.onopen = () => {
      // a bridge may have gone and come back while this socket was down: what was learned about it is read afresh
      c.appliedSync.seen = false
      if (c.ws === sock || c.cand === sock) sendHello(c, sock)
    }
    sock.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return
      let raw: unknown
      try {
        raw = JSON.parse(ev.data)
      } catch {
        return
      }
      // Only a frame the relay sent after the probe began shows the link works: the browser can hand over, on waking, frames
      // sent before the link died. A frame with no usable time counts for nothing.
      const sentAt = Date.parse(String((raw as { ts?: unknown } | null)?.ts))
      if (c.ws === sock && Number.isFinite(sentAt) && sentAt - c.clockOffset > c.probeBeganAt) c.lastRxAt = now()
      const res = parseFrame(raw, { direction: 'relay_to_app' })
      if (!res.ok) {
        if (c.ws === sock) c.noteUnknown(unknownOfFrame(raw)) // a socket let go of (below) is not ours to report
        return
      }
      const frame = res.frame
      // A candidate says nothing that counts until its `ready`; that one, if the probe has not answered first, makes it current.
      if (c.cand === sock) {
        if (frame.type !== 'ready') return
        // Over HTTPS the link in use may still carry the answer to a tap: taking over would fail it. The next minute tries again.
        if (c.ws instanceof HttpsSocket && pending.size > 0) return discardCandidate(c)
        // The link in use said something since its probe went out: slow, not dead. Taking over would fail what waits on it.
        const slow = c.probeNonce !== null && !(c.ws instanceof HttpsSocket) && c.lastRxAt > c.probeBeganAt
        if (slow) return discardCandidate(c)
        promoteCandidate(c, sock)
      }
      // Let go of but left open for its inbox answers (inboxLetGo): nothing else on it is ours any more.
      if (c.ws !== sock) {
        c.inboxAnswerOnOld(sock, frame)
        return
      }
      c.noteUnknown(unknownOfParsed(raw)) // an error code from a newer build: delivered as 'internal', still noted (O5)
      if (frame.type === 'ping') {
        send({ type: 'pong', nonce: frame.nonce })
        return
      }
      if (frame.type === 'pong') {
        c.lastPong = now()
        // The answer to the probe of this socket (its own nonce: a frame the browser held while the page slept proves nothing).
        if (c.probeNonce !== null && frame.nonce === c.probeNonce) {
          c.readsHeard(c.probeBeganAt)
          endProbe(c)
          discardCandidate(c) // the old link is alive: the one dialled beside its probe is not needed
        }
        // The answer to the latest keepalive ping: what the stable reset counts as proof that the link was alive (below).
        if (c.keepaliveNonce !== null && frame.nonce === c.keepaliveNonce) {
          c.readsHeard(c.keepaliveSentAt)
          c.answeredPingAt = c.keepaliveSentAt
          c.answeredAt = now()
        }
        // The answer to the ping behind the last catch-up ask, and no page came before it: there was nothing to send.
        if (c.catchupNonce !== null && frame.nonce === c.catchupNonce) c.awaitCatchup(false)
        return
      }
      if (frame.type === 'ready') {
        const relayNow = Date.parse(frame.ts)
        if (Number.isFinite(relayNow)) {
          const off = relayNow - now()
          // Clamped: `ready.ts` is the relay's word, and the Mac's window is only 5 min wide, so a relay that lied about
          // the time could otherwise choose where inside the window (days ahead) a signature falls.
          c.clockOffset =
            Math.abs(off) < 30_000 ? 0 : Math.max(-MAX_CLOCK_OFFSET_MS, Math.min(MAX_CLOCK_OFFSET_MS, off))
          // The screens read it from the store: a card's expiry is the relay's time, not this device's.
          if ((store.getState().clockOffset ?? 0) !== c.clockOffset) set(() => ({ clockOffset: c.clockOffset }))
        }
        if (c.dialTimer) clearTimeout(c.dialTimer)
        c.dialTimer = null
        c.ready = true
        c.connection++
        c.overHttps = overHttps
        if (overHttps) trySocketLater()
        armStable(c, sock) // the backoff starts over only if this link lasts (below), not now
        c.restartUntil = 0
        c.lastPong = now()
        c.keepaliveNonce = null
        c.answeredPingAt = 0
        c.answeredAt = 0
        set(() => ({ connection: 'online' }))
        setMeta({ retryAt: null, authFailed: false, authReason: null, lastCloseCode: null })
        c.dispatch(frame)
        // After dispatch: the frame's threads are stored, so a card in one of them is filed there on the first connect too.
        for (const u of unknownOfOpenCards(raw)) c.noteUnknown(u)
        for (const u of unknownOfReady(raw, frame)) c.noteUnknown(u) // a thread, status or session field left out
        for (const [eventId, patch] of c.inboxQueue) c.applyInboxPatch(eventId, patch) // the snapshot predates them
        doneOnReady(c) // Mark done made while the socket was down, before the next line sends it
        c.readsOnReady(frame) // and the read marks made while the socket was down
        c.tellOpen() // a conversation opened since the hello
        startPing(frame.policy.ping_ms)
        void c.flushOutbox()
        c.flushInbox()
        c.flushMediaFetches()
        return
      }
      c.dispatch(frame)
    }
    sock.onclose = (ev) => {
      // Every frame the relay sent on it has arrived: an inbox change still unanswered there goes out again.
      c.inboxSocketClosed(sock)
      if (c.cand === sock) return candidateClosed(ev)
      if (c.ws !== sock) return
      const wasReady = c.ready
      c.ws = null
      releaseAllAcks() // what was written to it will be written again on the next socket, which takes its own holds
      // beside a link over HTTPS the candidate is a WebSocket, likely blocked: the next dial goes over HTTPS at once instead
      const next = overHttps || ev.code === 4401 || ev.code === 4403 ? null : detachCandidate(c)
      socketGone(sock)
      if (c.closed) return
      // only a socket that was up opens the window: a 1012 at every dial (a proxy, a broken relay) must not redial for ever
      if (ev.code === WS_CLOSE.RESTARTING && wasReady) c.restartUntil = now() + RESTART_WINDOW_MS
      if (next) return c.adoptCand(next) // the dial beside it carries on: no backoff wait, no new socket (and no drop to log)
      setMeta({ lastCloseCode: ev.code })
      noteDrop(ev.code, ev.reason, wasReady)
      if (!wasReady) dialFailed(c, overHttps, ev.code)
      if (ev.code === 4401 || ev.code === 4403) {
        set(() => ({ connection: 'offline' }))
        setMeta({ authFailed: true, authReason: ev.reason ? ev.reason : null })
        return
      }
      scheduleReconnect(c, wasReady)
      // An expired session is refused with HTTP 401 before the upgrade, which a browser only reports as close code 1006.
      if (!wasReady && c.attempt >= 2) void probeSession(c)
    }
    sock.onerror = () => {}
  }

  /**
   * This network blocks the WebSocket, and HTTPS works: go on over HTTPS. A dial that hangs is cut for the first try only, so
   * a link that is just slow still gets its time if HTTPS brings nothing.
   */
  function goOverHttps(first: boolean) {
    if (c.closed || c.ready || c.overHttps || (c.ws && !first)) return
    const hung = c.ws
    c.ws = null
    clearLinkTimers(c)
    try {
      hung?.close()
    } catch {}
    if (c.retryTimer) clearTimeout(c.retryTimer)
    c.retryTimer = null
    c.overHttps = true
    connect()
  }

  function trySocketLater() {
    if (c.socketTimer) clearInterval(c.socketTimer)
    c.socketTimer = setInterval(() => {
      // not under a request that waits for its answer: the change of links would fail it
      if (canSend() && c.isVisible() && pending.size === 0) connect(true)
    }, TRY_SOCKET_MS)
  }

  /**
   * The candidate closed by itself. Usually it only failed to dial (a phone just unlocked has no network for a second or two):
   * while the live socket still owes its pong, another is dialled after the longer grace. A 4401 or 4403 is the
   * session ending: the live socket is let go (it is as dead as the session) and the client stops, as for that code on any socket.
   */
  function candidateClosed(ev: { code: number; reason: string }) {
    forgetCandidate(c)
    if (ev.code !== 4401 && ev.code !== 4403) {
      if (c.ws && c.probeNonce !== null) armRace(c, c.ws, RESUME_RACE_AFTER_MS)
      return
    }
    const old = c.ws
    c.ws = null
    if (old) {
      releaseAllAcks()
      if (!c.inboxLetGo(old))
        try {
          old.close()
        } catch {}
      socketGone(old)
    }
    if (c.closed) return
    noteDrop(ev.code, ev.reason, false)
    set(() => ({ connection: 'offline' }))
    setMeta({ lastCloseCode: ev.code, authFailed: true, authReason: ev.reason ? ev.reason : null })
  }

  function startPing(ms: number) {
    stopPing(c)
    c.pingMs = ms
    // A tick that fires far later than due (a hidden tab runs its timers about once a minute, a phone app is suspended) says
    // nothing about the link: with a 5 s ping it would otherwise read as a minute of silence and close a healthy socket. Such
    // a tick only pings; a tick a little late is measured up to when it was due. This is the web client's own rule, which is why its hello lists KEEPALIVE_LATE_FEATURE; the bridge gets the same rule with #2094.
    let due = now() + ms
    c.pingTimer = setInterval(() => {
      if (!canSend()) return
      const t = now()
      const late = t - due
      const measuredTo = Math.min(t, due)
      due = t + ms
      if (late <= ms * 2 && measuredTo - c.lastPong > ms * 2.5) {
        if (c.ws) giveUpOn(c.ws, 4000, 'no answer to the keepalive', true)
        return
      }
      const nonce = newId('m').slice(2, 14)
      c.keepaliveNonce = nonce
      c.keepaliveSentAt = now()
      send({ type: 'ping', nonce })
    }, ms)
  }
  /**
   * The link is dead: the keepalive heard nothing for 2.5 ping intervals, or a dial got no `ready` within HANDSHAKE_GIVE_UP_MS.
   * `code` and `reason` are what the console log and `lastCloseCode` say about it. Closing it is not enough: a dead socket stays CLOSING
   * for tens of seconds (a phone that slept), and while it is still `c.ws` the page reads "online" with nothing behind it and
   * no new socket is dialled. So the drop path runs here, now: the socket stops being ours, what waits on it is told, and a
   * new dial is scheduled. The browser's own close, whenever it comes, finds a socket that is no longer current and is ignored.
   */
  function giveUpOn(sock: WebSocket, code: number, reason: string, wasReady: boolean) {
    if (c.ws !== sock) return
    c.ws = null
    releaseAllAcks() // what was written to it will be written again on the next socket, which takes its own holds
    // Left open while inbox changes sent on it wait for their answer (a closing socket drops every frame).
    if (!c.inboxLetGo(sock))
      try {
        sock.close()
      } catch {}
    socketGone(sock)
    noteDrop(code, reason, wasReady)
    if (!wasReady) dialFailed(c, sock instanceof HttpsSocket, code)
    setMeta({ lastCloseCode: code })
    scheduleReconnect(c)
  }

  /**
   * The socket is no longer ours (it closed, or `reconnect()` let go of it): no request sent on it will be answered. Every
   * request still waiting hears that now, not after its own timer. An inbox change keeps its place until the socket closes.
   */
  function socketGone(sock: WebSocket | null) {
    c.ready = false
    stopPing(c)
    clearLinkTimers(c)
    c.inboxSocketGone(sock)
    const error = new NoAnswerError('internal', 'Connection lost')
    rejectAllPending(c, error)
    // A history page is sent back to the socket that asked for it: with that socket gone it will not come. Failing the
    // request also clears what it left behind (the `latestRequests` entry a newest-page request holds until it ends).
    for (const fail of [...c.historyErrors.values()]) fail(error)
  }

  c.blocked = createBlockedWatch(c)
  c.adoptCand = (sock) => adoptCandidate(c, sock, (s) => giveUpOn(s, DIAL_TIMEOUT_CODE, 'no handshake', false))
  c.canSend = canSend
  c.connect = connect
  c.goOverHttps = goOverHttps
  c.rejectAllPending = (err) => rejectAllPending(c, err)
  c.send = send
  c.socketGone = socketGone
  c.stopPing = () => stopPing(c)
  c.clearLinkTimers = () => clearLinkTimers(c)
}
