import { useEffect } from 'react'
import { useNavigate, useSearchParams } from 'react-router'

/** A thread's Overview page; `settings` opens its Settings tab. */
export const overviewPath = (id: string, settings = false) =>
  `/t/${encodeURIComponent(id)}/overview${settings ? '?settings=1' : ''}`

/** A project's Overview page shows its own few settings first (projects/ProjectSettings.tsx); this is the full page behind them. */
export const allSettingsPath = (id: string) => `/t/${encodeURIComponent(id)}/overview?all=1`

/** "Make it a project" (projects/MakeProjectScreen.tsx). */
export const makeProjectPath = (id: string) => `/t/${encodeURIComponent(id)}/project`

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
