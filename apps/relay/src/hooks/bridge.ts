// Bridge-signed reads: `GET /bridge/raw/:event_id` and `GET /bridge/digest?since=` (spec 3.8, 7.4).
import {
  ConnId,
  EventId,
  IsoTs,
  NOT_A_BOT_CONNECTION,
  newUlid,
  type SlackBotConnectionT,
  type SlackBotListItemT,
} from '@talos-app/protocol'
import { Hono } from 'hono'
import { verifyBridgeHttp } from '../auth/contract.ts'
import type { AppEnv } from '../services.ts'
import { buildDigestBody, eventsSince } from './digest.ts'
import { runtimeFor } from './runtime.ts'
import { getConn, listConns } from './store.ts'
import { type ConnRow, DAY_MS } from './types.ts'

export function bridgeRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  app.get('/bridge/raw/:event_id', async (c) => {
    const rt = runtimeFor(c.get('services'))
    const auth = await verifyBridgeHttp(c, new Uint8Array())
    if (!auth.ok) return c.json({ error: 'unauthorized' }, 401)
    const id = c.req.param('event_id')
    if (!EventId.safeParse(id).success) return c.json({ error: 'bad_request' }, 400)
    const { db, crypto } = rt.services
    const row = db
      .prepare(
        `select i.id, i.raw_enc from hooks_events e join hooks_inbound i on i.id = e.raw_id
         where e.event_id = ? and i.state != 'wiped'`,
      )
      .get(id) as { id: string; raw_enc: Buffer } | undefined
    if (!row || row.raw_enc.length === 0) return c.json({ error: 'not_found' }, 404)
    const bytes = crypto.decrypt(row.raw_enc, `hooks_inbound:${row.id}`)
    return c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
  })

  app.get('/bridge/digest', async (c) => {
    const rt = runtimeFor(c.get('services'))
    const auth = await verifyBridgeHttp(c, new Uint8Array())
    if (!auth.ok) return c.json({ error: 'unauthorized' }, 401)
    const q = c.req.query('since')
    let since = rt.now() - DAY_MS
    if (q !== undefined) {
      const ok = IsoTs.safeParse(q)
      if (!ok.success) return c.json({ error: 'bad_request' }, 400)
      since = Date.parse(q)
    }
    const now = rt.now()
    const body = buildDigestBody(rt, eventsSince(rt, since), { start: since, end: now })
    return c.json({ v: 1, id: newUlid(), ts: rt.iso(now), type: 'hook.digest', ...body })
  })

  // Slack bot connections (#1812): the bridge asks who a bot connection is before it stores a token or sends a reply.
  // The learned ids are on this route and never on a browser one. The relay serves one owner, so "this owner's" is every
  // connection it has.
  app.get('/bridge/slack-bot/:conn_id', async (c) => {
    const rt = runtimeFor(c.get('services'))
    const auth = await verifyBridgeHttp(c, new Uint8Array())
    if (!auth.ok) return c.json({ error: 'unauthorized' }, 401)
    const id = c.req.param('conn_id')
    const conn = ConnId.safeParse(id).success ? getConn(rt, id) : null
    if (!conn || !isSlackBot(conn)) return c.json(NOT_A_BOT_CONNECTION, 404)
    const known = (key: string, re: RegExp) => (re.test(conn.extra[key] ?? '') ? (conn.extra[key] as string) : null)
    const body: SlackBotConnectionT = {
      name: conn.name,
      thread: conn.thread,
      status: conn.status,
      bot_user_id: known('bot_user_id', /^[UW][A-Z0-9]{2,20}$/),
      bot_app_id: known('bot_app_id', /^A[A-Z0-9]{2,20}$/),
      team_id: known('team_id', /^T[A-Z0-9]{2,20}$/),
    }
    return c.json(body, 200, { 'cache-control': 'no-store' })
  })

  app.get('/bridge/slack-bots', async (c) => {
    const rt = runtimeFor(c.get('services'))
    const auth = await verifyBridgeHttp(c, new Uint8Array())
    if (!auth.ok) return c.json({ error: 'unauthorized' }, 401)
    const list: SlackBotListItemT[] = listConns(rt)
      .filter(isSlackBot)
      .map((x) => ({ conn_id: x.id, name: x.name, thread: x.thread, status: x.status }))
    return c.json(list, 200, { 'cache-control': 'no-store' })
  })

  return app
}

function isSlackBot(conn: ConnRow): boolean {
  return conn.integration === 'slack' && conn.extra.identity === 'bot'
}
