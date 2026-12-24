// The reconnect schedule and the session check after refused dials: what happens once a socket is gone.
import { endReasonOf, HttpError, sessionOver } from './http.ts'
import type { SocketCtx } from './socket-ctx.ts'

/** After repeated refused connections, ask /api/me whether the session is gone; if so stop and flag authFailed. */
export async function probeSession(c: SocketCtx) {
  if (c.probing) return
  c.probing = true
  try {
    await c.http.get('/api/me')
  } catch (e) {
    if (e instanceof HttpError && sessionOver(e.status, e.body) && !c.closed) {
      if (c.retryTimer) clearTimeout(c.retryTimer)
      c.retryTimer = null
      c.set(() => ({ connection: 'offline' }))
      c.setMeta({ authFailed: true, authReason: endReasonOf(e.body), retryAt: null })
    }
  } finally {
    c.probing = false
  }
}

/** The first redial after a link that was up is lost: quick, so a blip heals before anyone sees it (T3: 250 ms, jittered). */
const QUICK_REDIAL_MS = 250

export function scheduleReconnect(c: SocketCtx, wasReady = false) {
  if (c.closed) return
  if (c.retryTimer) clearTimeout(c.retryTimer)
  if (!c.isOnline()) {
    c.set(() => ({ connection: 'offline' }))
    c.setMeta({ networkOffline: true, retryAt: null })
    return
  }
  // The relay said 1012 ("restarting", a deploy): it is back in about a second, so for 30 s retry on a short fixed delay
  // that does not grow the backoff and does not show "unreachable".
  const restarting = c.now() < c.restartUntil
  c.set(() => ({ connection: restarting ? 'connecting' : 'unreachable' }))
  const quick = !restarting && wasReady && c.attempt === 0
  const delay = restarting
    ? 250 + c.rnd() * 500
    : quick
      ? QUICK_REDIAL_MS * (0.5 + c.rnd() / 2)
      : Math.min(c.maxMs, c.baseMs * 2 ** c.attempt) * (0.75 + c.rnd() * 0.5)
  if (!restarting) c.attempt++
  c.setMeta({ retryAt: c.now() + delay })
  c.retryTimer = setTimeout(() => {
    c.retryTimer = null
    c.connect()
  }, delay)
}
