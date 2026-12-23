// The pairing screen's own check: a device that is paired after all (the server says so for this session, and its key
// reads) has no business there. A key read that failed once, or a page reloaded on /enroll, would otherwise stay on it
// until the app is closed.
import { useEffect, useRef } from 'react'
import { createHttp } from '../../lib/http.ts'
import { onAppFront } from './reread.ts'

const http = createHttp()
/** Further looks after the first, for a read that comes back while the app stays in front. */
const AGAIN_MS = [1000, 3000, 10_000]

/**
 * `paired` runs before `leave`, only when the key here is the very device the server calls paired. A page that stopped being
 * `active` meanwhile (the owner pasted a new link, or went elsewhere) is not sent away. `paired` may run again: when one never
 * comes back, the next look does the work, so it must be safe to repeat.
 */
export function useLeaveIfPaired(
  active: boolean,
  deviceKey: (() => Promise<unknown>) | undefined,
  leave: () => void,
  paired?: () => Promise<void>,
) {
  const latest = useRef({ deviceKey, leave, paired })
  latest.current = { deviceKey, leave, paired }
  useEffect(() => {
    if (!active) return
    let live = true
    const look = async () => {
      try {
        const me = await http.get<{ device_pinned?: boolean; device_id?: string }>('/api/me')
        if (!live || me.device_pinned !== true) return
        const key = await latest.current.deviceKey?.()
        if (!live || !key) return
        const id = (key as { deviceId?: string }).deviceId
        if (id && id === me.device_id) await latest.current.paired?.()
        if (!live) return
        live = false
        latest.current.leave()
      } catch {
        // signed out, offline or still unreadable: the next look decides
      }
    }
    void look()
    const timers = AGAIN_MS.map((ms) => setTimeout(() => void look(), ms))
    const off = onAppFront(() => void look())
    window.addEventListener('online', look)
    return () => {
      live = false
      for (const t of timers) clearTimeout(t)
      off()
      window.removeEventListener('online', look)
    }
  }, [active])
}
