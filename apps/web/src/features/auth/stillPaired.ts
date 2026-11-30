// The pairing screen's own check: a device that is paired after all (the server says so for this session, and its key
// reads) has no business there. A key read that failed once, or a page reloaded on /enroll, would otherwise stay on it
// until the app is closed.
import { useEffect, useRef } from 'react'
import { createHttp } from '../../lib/http.ts'
import { onAppFront } from './reread.ts'

const http = createHttp()
/** Further looks after the first, for a read that comes back while the app stays in front. */
const AGAIN_MS = [1000, 3000, 10_000]

export function useLeaveIfPaired(active: boolean, deviceKey: (() => Promise<unknown>) | undefined, leave: () => void) {
  const latest = useRef({ deviceKey, leave })
  latest.current = { deviceKey, leave }
  useEffect(() => {
    if (!active) return
    let live = true
    const look = async () => {
      try {
        const me = await http.get<{ device_pinned?: boolean }>('/api/me')
        if (!live || me.device_pinned !== true) return
        const key = await latest.current.deviceKey?.()
        if (live && key) {
          live = false
          latest.current.leave()
        }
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
