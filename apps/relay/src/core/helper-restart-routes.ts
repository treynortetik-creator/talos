// `POST /bridge/restart`: the Mac's helper fetches the owner's held restart tap and says what came of it (helper-restart.ts). Signed
// with the bridge key like every /bridge call; what the phone reads is the relay's own words for an outcome, never text from the call.
import { HELPER_RESTART_TEXT, HelperRestartReq } from '@talos-app/protocol'
import { Hono } from 'hono'
import type { AppEnv } from '../services.ts'
import { bodyTimeout, limitBody } from './body-guard.ts'
import { bridgeAuth } from './index.ts'
import { runtimeOf } from './runtime.ts'

const BODY_CAP = 256
export const helperRestartRoutes = new Hono<AppEnv>()

helperRestartRoutes.post(
  '/bridge/restart',
  limitBody(() => BODY_CAP),
  bodyTimeout(),
  async (c) => {
    const auth = await bridgeAuth(c, BODY_CAP)
    if (auth instanceof Response) return auth
    let body: unknown
    try {
      body = JSON.parse(new TextDecoder().decode(auth.body))
    } catch {
      return c.json({ error: 'bad_request' }, 400)
    }
    const req = HelperRestartReq.safeParse(body)
    if (!req.success) return c.json({ error: 'bad_request' }, 400)
    const { bus, clock } = c.get('services')
    const helper = runtimeOf(c.get('services')).hub.helperRestart
    if (!('control_id' in req.data)) return c.json({ tap: helper.fetch() })
    const { control_id, outcome } = req.data
    if (!helper.settle(control_id, outcome)) return c.json({ error: 'not_pending' }, 409)
    await bus.toApps(
      {
        type: 'agent.recover.result',
        control_id,
        ok: outcome === 'restarting',
        text: HELPER_RESTART_TEXT[outcome],
        at: new Date(clock.now()).toISOString(),
      },
      { durable: true, once: `arr:${control_id}` },
    )
    return c.json({ tap: null })
  },
)
