// v2 feature routes. Every route keeps its declared guard, so default-deny holds.
import { Hono } from 'hono'
import { requireCsrf, requireSession } from '../auth/contract.ts'
import { bugInboxRoutes } from '../core/bug-inbox.ts'
import { bugReportRoutes } from '../core/bug-reports.ts'
import { helperRestartRoutes } from '../core/helper-restart-routes.ts'
import { pageRoutes } from '../core/pages.ts'
import { problemRoutes } from '../core/problems.ts'
import { runtimeOf } from '../core/runtime.ts'
import { shareRoutes } from '../core/share.ts'
import { widgetRoutes } from '../core/widgets.ts'
import type { AppEnv } from '../services.ts'

export const routes = new Hono<AppEnv>()

// WP-V1 (health): GET /api/status (Settings -> Health) and POST /api/health/test (the test button). Relay features, so
// they answer with the Mac offline.
routes.get('/api/status', requireSession, (c) => c.json(runtimeOf(c.get('services')).health.status()))
routes.post('/api/health/test', requireSession, requireCsrf, async (c) => {
  const rt = runtimeOf(c.get('services'))
  // nobody to alert: say so instead of reporting success (the button is the owner's one proof that the path works). A
  // subscription row that no longer opens still counts as somebody: the test must try it and report it as failed. An iPhone
  // with native push (APNs) is somebody too (R1-8).
  let unreadable = 0
  const readable = rt.store.listSubs(() => void unreadable++).length
  if (readable + unreadable === 0 && !rt.push.hasNtfy && !rt.push.hasApnsPath)
    return c.json({ error: 'no_alert_path', message: 'Nobody to alert: no subscribed device and ntfy off.' }, 409)
  return c.json(await rt.push.sendTest())
})

routes.route('/', shareRoutes)
routes.route('/', problemRoutes)
routes.route('/', bugReportRoutes)
routes.route('/', bugInboxRoutes)
routes.route('/', pageRoutes)
routes.route('/', widgetRoutes)
routes.route('/', helperRestartRoutes)
