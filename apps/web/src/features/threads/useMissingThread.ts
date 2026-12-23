// What a thread that is not in the list means. The list on screen can be the one saved last time, and a notification usually
// fires for a thread made since, so a missing thread is not gone until the relay has said so on this connection.
import { useEffect, useRef, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { GONE_GRACE_MS, HANDSHAKE_GIVE_UP_MS } from '../../lib/socket-constants.ts'

/** Offline this long, the screen says so. Not at once, because a phone that just woke says "offline" for a moment. */
export const OFFLINE_WAIT_MS = 2000
/** Without an answer from the relay this long, the screen says so: a slow first dial still gets to finish. */
export const DIAL_WAIT_MS = HANDSHAKE_GIVE_UP_MS + 1000
/** The longest wait for the next catch-up page. The first is sent right behind `ready`, and often there is none. */
export const PAGE_WAIT_MS = 5000

/**
 * - `waiting`: the relay may still name it.
 * - `cut-off`: the same, but there has been no connection for a while: say so, and offer a way out. Time alone never makes it more.
 * - `gone`: the relay answered and does not have it. The owner belongs on the thread list.
 */
export type MissingThread = 'waiting' | 'cut-off' | 'gone'

/**
 * What to do about the thread this screen shows; null while it is in the list (`present`). Use it in a component keyed by the
 * thread. A list that is still empty says nothing about any thread.
 */
export function useMissingThread(present: boolean): MissingThread | null {
  const loaded = useTalos((s) => s.threads.length > 0)
  const connection = useTalos((s) => s.connection)
  const readySeq = useTalos((s) => s.readySeq)
  const catchingUp = useTalos((s) => s.catchingUp === true)
  const page = useTalos((s) => (s.catchingUp ? s.lastSeq : 0)) // each page starts the wait for the next one again
  const readyAtMount = useRef(readySeq)
  // it was in the list while this screen was open: only the relay takes a thread out, so its word is already here
  const wasPresent = useRef(present)
  useEffect(() => {
    if (present) wasPresent.current = true
  }, [present])

  // No connection: nothing is decided, however long it lasts. Once said, it stays said until the connection is back.
  const away = connection !== 'online'
  const awayMs = connection === 'offline' ? OFFLINE_WAIT_MS : DIAL_WAIT_MS
  const [cutOff, setCutOff] = useState(false)
  useEffect(() => {
    if (!away) return setCutOff(false)
    if (present) return
    const t = setTimeout(() => setCutOff(true), awayMs)
    return () => clearTimeout(t)
  }, [away, awayMs, present])

  // after a warm resume the connection can still read 'online' on a dead socket, so without a new `ready` it is not an answer yet
  const answered = readySeq === undefined || readySeq !== readyAtMount.current || wasPresent.current
  const [wait, ms] = !answered ? ['stale', GONE_GRACE_MS] : catchingUp ? [`page ${page}`, PAGE_WAIT_MS] : ['none', 0]
  const deciding = loaded && !present && !away
  const [waited, setWaited] = useState<string | null>(null)
  useEffect(() => {
    if (!deciding || wait === 'none') return
    const t = setTimeout(() => setWaited(wait), ms)
    return () => {
      clearTimeout(t)
      setWaited(null)
    }
  }, [deciding, wait, ms])

  if (present) return null
  if (away) return cutOff ? 'cut-off' : 'waiting'
  return deciding && (wait === 'none' || waited === wait) ? 'gone' : 'waiting'
}
