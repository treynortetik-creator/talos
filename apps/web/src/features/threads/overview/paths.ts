import { useEffect } from 'react'
import { useNavigate, useSearchParams } from 'react-router'

/** A thread's Overview page; `settings` opens its Settings tab. */
export const overviewPath = (id: string, settings = false) =>
  `/t/${encodeURIComponent(id)}/overview${settings ? '?settings=1' : ''}`

/**
 * Links made before the Overview page (`/t/<id>?settings=1`) opened the settings sheet: they land on the Settings tab now.
 * `ready` is false while the thread is not known yet (nothing to open).
 */
export function useLegacySettingsLink(threadId: string | undefined, ready = true): void {
  const nav = useNavigate()
  const [params] = useSearchParams()
  const wants = params.get('settings') === '1'
  useEffect(() => {
    if (wants && ready && threadId) nav(overviewPath(threadId, true), { replace: true })
  }, [wants, ready, threadId, nav])
}
