// The resume race: the page comes back after a long absence, the old socket may have died without a close event, and a new
// socket is dialled beside the probe of the old one. The first to prove the link alive stays; the other is let go.
import {
  CARD_CODE_FEATURE,
  CATCHUP_SNAPSHOT_FEATURE,
  MESSAGE_FILES_FEATURE,
  newUlid,
  QUIET_LINES_FEATURE,
  REPLY_PARTIAL_FEATURE,
  REPLY_PIECES_FEATURE,
  SECRET_CARD_FEATURE,
  SESSION_LISTS_HELD_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  THREAD_SLEEP_FEATURE,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { openThreads } from '../features/threads/liveReply.ts'
import { HttpsSocket } from './https-socket.ts'
import { releaseAllAcks } from './reloadHold.ts'
import {
  BIG_SEND_BYTES,
  KEEPALIVE_LATE_FEATURE,
  RESUME_RACE_FAST_AFTER_MS,
  RESUME_RACE_FAST_MS,
  RESUME_RACE_GRACE_MS,
} from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'

/** The probe was answered, or the old socket is gone anyway: the candidate is no longer wanted. It never carried anything. */
export function discardCandidate(c: SocketCtx) {
  const sock = c.cand
  forgetCandidate(c)
  if (!sock) return
  try {
    sock.close()
  } catch {}
}

/**
 * The candidate's `ready` came before the probe's answer: it takes over. The old socket is let go the way a replacement does it
 * (acks released, requests on it failed, the probe ended), then the candidate is the current socket and its `ready` is
 * handled as any other, so the outbox and the pending frames go out on it once.
 */
export function promoteCandidate(c: SocketCtx, sock: WebSocket) {
  if (c.cand !== sock) return
  forgetCandidate(c)
  const old = c.ws
  if (old) {
    c.ws = null
    releaseAllAcks() // what was written to it is written again on the new socket, which takes its own holds
    if (!c.inboxLetGo(old))
      try {
        old.close()
      } catch {}
    c.socketGone(old)
  }
  c.ws = sock
  c.dialAt = c.now()
}

/** `sock` is the new candidate: it is not current yet, and is given up on if it is not ready within the handshake limit. */
export function startCandidate(c: SocketCtx, sock: WebSocket) {
  c.cand = sock
  c.candAt = c.now()
  c.candTimer = setTimeout(() => {
    if (c.cand === sock) discardCandidate(c)
  }, c.handshakeGiveUpMs)
}

/** The candidate closed by itself before it won: it is forgotten (nothing to close), the live socket's probe decides. */
export function forgetCandidate(c: SocketCtx) {
  if (c.candTimer) clearTimeout(c.candTimer)
  c.candTimer = null
  c.cand = null
}

/** The open conversations as `sock` tells them. Over HTTPS none: each faster update of a reply could cost a request of its own. */
export const openOn = (sock: WebSocket): string[] => (sock instanceof HttpsSocket ? [] : openThreads())

/** The first frame on a new socket, current or candidate. */
export function sendHello(c: SocketCtx, sock: WebSocket) {
  const open = openOn(sock)
  c.toldOpen.set(sock, open.join())
  sock.send(
    JSON.stringify({
      v: 1,
      type: 'hello',
      id: newUlid(),
      ts: new Date(c.now()).toISOString(),
      role: 'app',
      device_id: c.key?.deviceId,
      last_seq: c.store.getState().lastSeq,
      seq_run: c.store.getState().seqRun,
      visible: c.isVisible(),
      ...(open.length ? { open } : {}),
      // this build reads a features list of up to FEATURES_MAX: the relay then sends the bridge's whole list; and it draws a pairing code
      // (CardCodeSheet), so the relay may send this socket a `card.code` after its own tap
      client: {
        ...c.info,
        features: [
          MESSAGE_FILES_FEATURE,
          WIDE_FEATURES_FEATURE,
          QUIET_LINES_FEATURE,
          THREAD_SLEEP_FEATURE,
          CARD_CODE_FEATURE,
          SESSION_THREAD_COMMANDS_FEATURE,
          SESSION_LISTS_HELD_FEATURE, // keeps a thread's `/` list for LISTS_HELD_FRESH_MS: the relay sends an unchanged one now and then
          REPLY_PARTIAL_FEATURE, // may be sent `reply.partial` (the reply as it is written) while this page is on screen
          REPLY_PIECES_FEATURE, // and only what was added to it
          SECRET_CARD_FEATURE, // draws the private card's hidden field and may send `secret.give` / `secret.keys`
          CATCHUP_SNAPSHOT_FEATURE, // takes one snapshot after a long absence (socket-catchup-snapshot.ts)
          // may be asked for a 5 s ping: a late tick is not silence here (socket-connection.ts startPing). Over HTTPS each ping is a
          // request of its own, and a dead link shows in the open one anyway: the slow ping will do.
          ...(sock instanceof HttpsSocket ? [] : [KEEPALIVE_LATE_FEATURE]),
        ],
      },
    }),
  )
}

/**
 * The old socket is going (closed, or replaced at the probe deadline) and a candidate is still being dialled: take it out of the
 * race, still open, so the caller can make it the dial instead of starting a new one through the backoff. One that already ended
 * is closed and null comes back. Call it before the old socket's link timers are cleared (that discards the candidate).
 */
export function detachCandidate(c: SocketCtx): WebSocket | null {
  const sock = c.cand
  if (!sock) return null
  if (c.closed || sock.readyState > 1) {
    discardCandidate(c)
    return null
  }
  forgetCandidate(c)
  return sock
}

/** `sock` (from detachCandidate) is now the current socket, still waiting for `ready`, with what is left of its handshake time. */
export function adoptCandidate(c: SocketCtx, sock: WebSocket, giveUp: (sock: WebSocket) => void) {
  c.ws = sock
  c.ready = false
  c.dialAt = c.candAt
  c.set(() => ({ connection: 'connecting' }))
  c.dialTimer = setTimeout(
    () => {
      c.dialTimer = null
      if (c.closed || c.ws !== sock || c.ready || sock.readyState > 1) return
      giveUp(sock)
    },
    Math.max(0, c.handshakeGiveUpMs - (c.now() - c.candAt)),
  )
}

/**
 * Does the link to `sock` still work, though its pong is missing? Bytes still leaving (a big send on a slow uplink), an upload
 * running, or any frame heard since the probe began mean it does: replacing it would cut the send off to start over (#2054).
 * Over HTTPS a frame counts as leaving until its request is answered, the probe's own ping too: only a big send is one.
 */
export function linkLooksAlive(c: SocketCtx, sock: WebSocket): boolean {
  const leaving = sock instanceof HttpsSocket ? BIG_SEND_BYTES : 0
  return sock.bufferedAmount > leaving || c.uploads > 0 || c.lastRxAt > c.probeBeganAt
}

/**
 * The probe of `sock` is out: if its pong is still missing after the grace, dial the candidate. One timer per probe. After a
 * long absence the grace is short (the phone had time to lose the link); a living but slow link is not hurt by it: the
 * candidate needs a whole handshake, the pong one round trip, and a link that is moving data is never raced (linkLooksAlive).
 */
export function armRace(c: SocketCtx, sock: WebSocket, awayFor = 0) {
  if (c.raceTimer || c.cand) return
  c.raceTimer = setTimeout(
    () => {
      c.raceTimer = null
      if (c.ws !== sock || c.probeNonce === null) return
      // Back after a while: an upload or bytes left from before the phone slept prove nothing, only a frame heard since does.
      const alive = awayFor > 0 ? c.lastRxAt > c.probeBeganAt : linkLooksAlive(c, sock)
      if (!alive) c.connect(true)
    },
    awayFor >= RESUME_RACE_FAST_AFTER_MS ? RESUME_RACE_FAST_MS : RESUME_RACE_GRACE_MS,
  )
}
