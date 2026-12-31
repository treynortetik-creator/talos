// The owner's lists on the server (protocol widgets.ts): the last copy the Mac sent, for an iPhone's Home Screen while the Mac is away, and
// the key a phone's widget reads them with.
//   - POST /api/widgets/key    (session + CSRF, pinned device): this phone's key, one per phone
//   - DELETE /api/widgets/key  (session + CSRF): takes it back
//   - GET /api/widgets, POST /api/widgets/ticks: the key's two routes (`Authorization: Bearer talos_widget_<43>`)
// The key reads lists, one line on how the agent is (the open question's title or its own status) and the next schedules (time and name),
// and ticks items (the lists, ticks and schedules are for iPhone apps before 0.1.104; the widget Talos uses the one line); nothing else: no messages, no answer to a card, no other route. It dies with the sign-in that made
// it (sign-out, revoke, run out), so nothing has to remember to take it back. A tick goes to the Mac as `widget.ticks` and carries no words
// but those of the item it names. It waits here, one row per item, until the Mac's own word on the list holds it: not among the queued
// messages, and with no end. It carries the time of the tap, so it never undoes a newer change.
import { createHash, randomBytes } from 'node:crypto'
import {
  applyWidgetTicks,
  b64urlEncode,
  type FrameOf,
  newId,
  WIDGET_LIMITS,
  WIDGET_SECRET_RE,
  type WidgetGlanceT,
  WidgetKeyBody,
  type WidgetRunT,
  type WidgetT,
  WidgetTicksBody,
  type WidgetTickT,
} from '@talos-app/protocol'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { getSession, requireCsrf, requireSession, sessionActive } from '../auth/contract.ts'
import { RateLimiter } from '../auth/limits.ts'
import type { AppEnv, RelayServices } from '../services.ts'
import { bodyTimeout, lateRequest, limitBody } from './body-guard.ts'
import { openJson, sealJson } from './crypto.ts'
import { runtimeOf } from './runtime.ts'
import { ipOf } from './share.ts'

type Deps = Pick<RelayServices, 'db' | 'crypto' | 'bus'>
const aad = (id: string) => `core_widgets:${id}`
const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')

function open<T>(d: Deps, id: string, sealed: Buffer): T | null {
  try {
    return openJson<T>(d.crypto, sealed, aad(id))
  } catch {
    return null // sealed with a data key this server no longer has: the Mac sends it again
  }
}

/** The ticks of this list that the Mac has not shown back yet, one per item. */
function waiting(d: Deps, id: string): WidgetTickT[] {
  const rows = d.db.prepare('select sealed from core_widget_ticks where widget_id = ?').pluck().all(id) as Buffer[]
  return rows.map((r) => open<WidgetTickT>(d, id, r)).filter((t) => t !== null)
}
const fits = (w: WidgetT, t: WidgetTickT) => applyWidgetTicks(w.elements, [t]).applied > 0

function tell(d: Deps, widget_id: string, ticks: readonly WidgetTickT[]): void {
  for (let i = 0; i < ticks.length; i += WIDGET_LIMITS.items)
    void d.bus.toBridge(
      { type: 'widget.ticks', widget_id, ticks: ticks.slice(i, i + WIDGET_LIMITS.items) },
      { durable: false },
    )
}

/**
 * The Mac's news: what is no longer among `ids` goes, the one that changed takes its place. A tick it already holds, or that no longer
 * fits, has waited enough; one it does not hold yet is sent (again): after a connect the Mac tells every list, so that is when it gets them.
 */
export function onWidgetState(d: Deps, f: Pick<FrameOf<'widget.state'>, 'ids' | 'widget' | 'runs'>): void {
  const w = f.widget
  if (f.runs)
    d.db
      .prepare('insert or replace into core_widget_runs (id, sealed) values (1, ?)')
      .run(sealJson(d.crypto, f.runs, aad('runs')))
  const left = d.db.transaction((): WidgetTickT[] => {
    for (const table of ['core_widgets', 'core_widget_ticks'])
      d.db
        .prepare(`delete from ${table} where widget_id not in (select value from json_each(?))`)
        .run(JSON.stringify(f.ids))
    if (!w) return []
    d.db
      .prepare(
        'insert into core_widgets (widget_id, sealed) values (?, ?) on conflict (widget_id) do update set sealed = excluded.sealed',
      )
      .run(w.id, sealJson(d.crypto, w, aad(w.id)))
    const left = waiting(d, w.id).filter((t) => fits(w, t))
    d.db.prepare('delete from core_widget_ticks where widget_id = ?').run(w.id)
    keep(d, w.id, left)
    return left
  })()
  if (w) tell(d, w.id, left)
}

function keep(d: Deps, id: string, ticks: readonly WidgetTickT[]): void {
  const put = d.db.prepare(
    'insert or replace into core_widget_ticks (widget_id, element, item, sealed) values (?, ?, ?, ?)',
  )
  for (const t of ticks) put.run(id, t.element, t.item, sealJson(d.crypto, t, aad(id)))
}

/** Every list this server holds, with the ticks that wait in it, the one changed last first. */
function listWidgets(d: Deps): WidgetT[] {
  const rows = d.db.prepare('select widget_id, sealed from core_widgets').all() as {
    widget_id: string
    sealed: Buffer
  }[]
  return rows
    .map((r) => open<WidgetT>(d, r.widget_id, r.sealed))
    .filter((w) => w !== null)
    .map((w) => ({ ...w, elements: applyWidgetTicks(w.elements, waiting(d, w.id)).elements }))
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))
}

/** How the agent is and what comes next: from the cards, the threads' status and the Mac's schedules this server already holds. */
function glance(services: RelayServices): WidgetGlanceT {
  const { store, hub, follow } = runtimeOf(services)
  const cfg = hub.agentConfig()
  const card = store.openCards(services.clock.now())[0]
  const said = store.allStatuses()
  const live = follow.threadsNow()
  const waits = card?.thread_id ?? said.find((s) => s.state === 'needs_you')?.thread_id ?? live.waits[0]
  const thread = waits ?? said.find((s) => s.state === 'working')?.thread_id ?? live.working[0]
  const label = said.find((s) => s.thread_id === thread)?.label
  const name =
    cfg?.notifications.show_thread_names === 'none' ? undefined : cfg?.threads.find((t) => t.id === thread)?.name
  const text = (waits ? (card?.title ?? label) : (label ?? name))?.slice(0, 120)
  const { bridge_online, last_seen } = hub.presence()
  const runs = services.db.prepare('select sealed from core_widget_runs').pluck().get() as Buffer | undefined
  return {
    state: waits ? 'needs' : thread ? 'working' : 'quiet',
    ...(text ? { text } : {}),
    ...(thread ? { ref: store.pushRef(thread) } : {}),
    offline_since: bridge_online ? null : (last_seen ?? new Date(services.clock.now()).toISOString()),
    runs: (runs && open<WidgetRunT[]>(services, 'runs', runs)) ?? [],
  }
}

const YEAR_MS = 365 * 86_400_000
/** The ticks with the time of each tap by the Mac's clock, whatever the phone's clock says: so long ago as the phone counts, from now. */
function byMacClock(services: RelayServices, body: { now: string; ticks: WidgetTickT[] }): WidgetTickT[] {
  const now = services.clock.now() - runtimeOf(services).store.macClockSkew()
  return body.ticks.map((t) => {
    const ago = Date.parse(body.now) - Date.parse(t.at ?? body.now)
    return { ...t, at: new Date(now - Math.min(Math.max(ago, 0), YEAR_MS)).toISOString() }
  })
}

type KeyRow = { id: string; device_id: string; session_id: string }
const devicePinned = (d: Pick<Deps, 'db'>, id: string) =>
  Boolean(d.db.prepare('select 1 from auth_devices where id = ? and pinned = 1 and revoked = 0').get(id))

/** Whose key this is: only while its phone is paired and the sign-in it was made in lasts. */
function keyOf(services: RelayServices, secret: string): KeyRow | null {
  const r = services.db
    .prepare('select id, device_id, session_id from core_widget_keys where secret_hash = ?')
    .get(hash(secret)) as KeyRow | undefined
  if (!r || !devicePinned(services, r.device_id)) return null
  return sessionActive({ sessionId: r.session_id, deviceId: r.device_id }) ? r : null
}

const MIN = 60_000
/** A widget asks about every half hour; a person ticks a whole list in a minute. */
const LIMITS = {
  widget_ip: [{ capacity: 60, windowMs: MIN }],
  widget_key: [
    { capacity: 60, windowMs: MIN },
    { capacity: 600, windowMs: 60 * MIN },
  ],
}
const limiters = new WeakMap<RelayServices, RateLimiter>()
const limiterOf = (s: RelayServices): RateLimiter => {
  const v = limiters.get(s) ?? new RateLimiter(s.clock, LIMITS)
  limiters.set(s, v)
  return v
}

/** The key in the header, checked; every refusal is the same 401, which says nothing about why. */
function authed(c: Context<AppEnv>): KeyRow | Response {
  const services = c.get('services')
  const limiter = limiterOf(services)
  const secret = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
  const slow = (r: ReturnType<RateLimiter['take']>) =>
    r.ok ? null : c.json({ error: 'rate_limited' }, 429, { 'Retry-After': String(r.retryAfterS) })
  const byIp = slow(limiter.take('widget_ip', ipOf(c)))
  if (byIp) return byIp
  const key = secret && WIDGET_SECRET_RE.test(secret) ? keyOf(services, secret) : null
  if (!key) return c.json({ error: 'widget_key_invalid' }, 401)
  return slow(limiter.take('widget_key', key.id)) ?? key
}

export const widgetRoutes = new Hono<AppEnv>()

widgetRoutes.use('/api/widgets', async (c, next) => {
  await next()
  c.header('Cache-Control', 'no-store')
})

const small = limitBody(() => 1024)
widgetRoutes.post('/api/widgets/key', requireSession, requireCsrf, small, bodyTimeout(), async (c) => {
  const services = c.get('services')
  const { db, clock } = services
  const body = WidgetKeyBody.safeParse(await c.req.json().catch(() => null))
  if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
  if (!body.success) return c.json({ error: 'bad_request' }, 400)
  const session = getSession(c)
  if (!session?.deviceId || !devicePinned(services, session.deviceId))
    return c.json({ error: 'device_not_pinned' }, 403)
  if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401) // signed out while the body came in
  // the phone still holds its key: it goes on under this sign-in
  const kept = db
    .prepare('update core_widget_keys set session_id = ? where device_id = ? and id = ?')
    .run(session.sessionId, session.deviceId, body.data.have ?? '')
  if (kept.changes > 0) return c.json({ id: body.data.have as string })
  const id = newId('wk')
  const secret = `talos_widget_${b64urlEncode(randomBytes(32))}`
  db.prepare(
    'insert or replace into core_widget_keys (device_id, id, session_id, secret_hash, created_at) values (?, ?, ?, ?, ?)',
  ).run(session.deviceId, id, session.sessionId, hash(secret), clock.now())
  return c.json({ id, secret }, 200, { 'Cache-Control': 'no-store' })
})

widgetRoutes.delete('/api/widgets/key', requireSession, requireCsrf, (c) => {
  const device = getSession(c)?.deviceId
  if (device) c.get('services').db.prepare('delete from core_widget_keys where device_id = ?').run(device)
  return c.body(null, 204)
})

widgetRoutes.get('/api/widgets', (c) => {
  const key = authed(c)
  if (key instanceof Response) return key
  const services = c.get('services')
  return c.json({ widgets: listWidgets(services), glance: glance(services) })
})

widgetRoutes.post(
  '/api/widgets/ticks',
  limitBody(() => 32 * 1024),
  bodyTimeout(),
  async (c) => {
    const key = authed(c)
    if (key instanceof Response) return key
    const services = c.get('services')
    const body = WidgetTicksBody.safeParse(await c.req.json().catch(() => null))
    if (lateRequest(c)) return c.json({ error: 'request_timeout' }, 408)
    if (!body.success) return c.json({ error: 'bad_request' }, 400)
    // the sign-in may have ended while the body came in
    if (!sessionActive({ sessionId: key.session_id, deviceId: key.device_id }))
      return c.json({ error: 'widget_key_invalid' }, 401)
    const { widget_id } = body.data
    const find = () => listWidgets(services).find((w) => w.id === widget_id)
    const was = find()
    if (!was) return c.json({ error: 'not_found' }, 404)
    const landed = byMacClock(services, body.data).filter((t) => fits(was, t))
    services.db.transaction(() => keep(services, widget_id, landed))()
    tell(services, widget_id, landed)
    return c.json({ widget: find() })
  },
)
