// /api/integrations/catalog, /api/connections*, /api/inbox (spec 3.8, 7.7). Every route needs a session; writes also CSRF.
import { assertPublicFeedUrl, type IntegrationModule, moduleExtras, signStandard } from '@talos-app/integrations'
import { ConnectionCreate, IntegrationId, type RouteRes, routes, type SetupSpecT, ThreadId } from '@talos-app/protocol'
import { Hono, type MiddlewareHandler } from 'hono'
import { getSession, requireCsrf, requireSession, sessionActive } from '../auth/contract.ts'
import type { AppEnv } from '../services.ts'
import { claimsSecret, issueClaim } from './claim.ts'
import { AdvancedFilters, defaultToggles, effectiveToggles } from './filters.ts'
import { listInbox } from './inbox.ts'
import { handleHookRequest, idle, integrationEnabled } from './ingest.ts'
import { deletePeerConn } from './peer.ts'
import { type PollOutcome, pollConnection, pollSoon, saveState, stateOf } from './poller.ts'
import { knownThreads } from './route.ts'
import { runtimeFor } from './runtime.ts'
import {
  countConns,
  credsFor,
  deleteConn,
  getConn,
  insertConn,
  keptSince,
  lastDeliveryId,
  listConns,
  pauseConnsOf,
  rotateSecret,
  saveCreds,
  secretsFor,
  stats24h,
  updateConn,
} from './store.ts'
import {
  type ConnRow,
  DEVICE_REMOVED,
  type HooksRuntime,
  MAX_CONNECTIONS,
  OLD_SECRET_GRACE_MS,
  PREV_SECRET,
  PREV_SECRET_UNTIL,
} from './types.ts'

/** Connection `extra` key listing the setup secrets the relay used once and then deleted. */
const PROVISIONED = 'provisioned_forgot'

type ProvisionResult = { ok: true; forgot: string[]; extra: Record<string, string> } | { ok: false; error: string }

/** Runs the module's one-time vendor provisioning when setup secrets were just supplied. Returns the secret fields to forget. */
async function provisionOnce(
  r: HooksRuntime,
  conn: Pick<ConnRow, 'id' | 'integration'>,
  mod: IntegrationModule,
  secrets: Record<string, string>,
  extra: Record<string, string>,
): Promise<ProvisionResult> {
  const provision = moduleExtras(mod).provision
  if (!provision || Object.keys(secrets).length === 0) return { ok: true, forgot: [], extra: {} }
  const done = await provision({
    fetch: r.opts.fetch ?? globalThis.fetch,
    hookUrl: `${r.services.env.PUBLIC_ORIGIN}/hook/${conn.integration}/${conn.id}`,
    secret: secretsFor(r, conn.id)[0] as string,
    secrets,
    extra,
  })
  return done.ok
    ? { ok: true, forgot: done.forget, extra: done.extra ?? {} }
    : { ok: false, error: done.error ?? 'failed' }
}

function connectionJson(rt: HooksRuntime, c: ConnRow) {
  const mod = rt.module(c.integration)
  const s = stats24h(rt, c.id)
  return {
    id: c.id,
    integration: c.integration,
    name: c.name,
    thread: c.thread,
    status: c.status,
    setup_device_id: c.setup_device_id,
    ...(c.paused_reason === DEVICE_REMOVED ? { paused_by_device_removal: true } : {}),
    filters: effectiveToggles(mod, c.filters),
    advanced: c.advanced,
    created_at: rt.iso(c.created_at),
    last_event_at: c.last_event_at ? rt.iso(c.last_event_at) : null,
    kept_24h: s.kept,
    received_24h: s.received,
    // the identity only, never the rest of `extra` (learned ids stay on the relay)
    ...(c.integration === 'slack'
      ? { identity: c.extra.identity === 'bot' ? ('bot' as const) : ('owner' as const) }
      : {}),
  }
}

/** The spec's default thread (7.1 routing), checked against the configured threads. Null = no such thread. */
function resolveThread(rt: HooksRuntime, spec: SetupSpecT, requested: string | undefined): string | null {
  const cfg = rt.services.agentConfig()
  const fallback = spec.default_thread === 'work' ? (cfg?.work.thread ?? 'inbox') : 'inbox'
  const t = requested ?? fallback
  return ThreadId.safeParse(t).success && knownThreads(rt).has(t) ? t : null
}

type Split = { ok: true; extra: Record<string, string>; secrets: Record<string, string> } | { ok: false; error: string }

/**
 * Setup values a module takes that are not wizard fields (plain, never secret). Slack: whose Slack the connection listens
 * to, the owner's or an agent's bot, chosen once when it is made; and the bot's user id, which overrides the one Slack
 * would teach it (ingest `learn`). Only Slack takes them.
 */
const SETUP_EXTRA: Partial<Record<string, Record<string, { pattern: string; createOnly?: boolean }>>> = {
  slack: {
    identity: { pattern: '^(owner|bot)$', createOnly: true },
    bot_user_id: { pattern: '^[UW][A-Z0-9]{2,20}$' },
  },
}

/** Sorts submitted wizard fields into plain settings and secrets, checking each against the setup spec. */
function splitFields(spec: SetupSpecT, fields: Record<string, string>, create = false): Split {
  const extra: Record<string, string> = {}
  const secrets: Record<string, string> = {}
  const specs = new Map(spec.connect.flatMap((s) => (s.type === 'field' ? ([[s.key, s]] as const) : [])))
  const plain = SETUP_EXTRA[spec.id] ?? {}
  for (const [k, v] of Object.entries(fields)) {
    const p = Object.hasOwn(plain, k) ? plain[k] : undefined
    if (p && !specs.has(k)) {
      if (p.createOnly && !create) return { ok: false, error: `${k} is set when the connection is made` }
      if (v === '') continue
      if (!new RegExp(p.pattern).test(v)) return { ok: false, error: `${k} does not look right` }
      extra[k] = v
      continue
    }
    const f = specs.get(k)
    if (!f) return { ok: false, error: `unknown field: ${k.slice(0, 40)}` }
    if (v === '') continue
    if (v.length > 2000) return { ok: false, error: `${k} is too long` }
    if (f.pattern && !new RegExp(f.pattern).test(v)) return { ok: false, error: `${k} does not look right` }
    ;(f.secret ? secrets : extra)[k] = v
  }
  if (extra.feed_url) {
    try {
      assertPublicFeedUrl(extra.feed_url)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'bad feed address' }
    }
  }
  return { ok: true, extra, secrets }
}

/** First required field (one whose help text does not start with "Optional") that is still empty. */
function missingRequired(spec: SetupSpecT, have: Set<string>): string | null {
  for (const s of spec.connect)
    if (s.type === 'field' && !/^optional/i.test(s.help ?? '') && !have.has(s.key)) return s.key
  return null
}

/** Linked agents (peer) are set up from the Mac, not through this API. A `peer` row made here would get a secret P2 later trusts. */
const PEER_REFUSAL = { error: 'peer_from_mac', detail: 'Linked agents are set up from the Mac.' } as const

/** One poll, drained; the count is what the inbox kept (after dedup and filtering), not the notifications read. */
async function pollAndCount(r: HooksRuntime, conn: ConnRow, opts: { join?: boolean } = {}): Promise<PollOutcome> {
  const mark = lastDeliveryId(r, conn.id)
  const polled = await pollConnection(r, conn, opts)
  await idle(r)
  return polled.ok ? { ok: true, count: keptSince(r, conn.id, mark) } : polled
}

/**
 * Around the two routes that remove a device (routes.ts): pauses the connections it set up. Not on every revoked row: a new
 * Mac or a moved local server ends the old window's device too, and nobody removed anything there.
 */
export const pauseWithDevice: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next()
  const id = c.req.param('id')
  if (id && c.res.ok) pauseConnsOf(runtimeFor(c.get('services')), id)
}

export function apiRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  const rt = (c: { get(k: 'services'): AppEnv['Variables']['services'] }) => runtimeFor(c.get('services'))
  // Credentials saves in the order they were sent, and the last one that wrote each setting (`<connection>:<setting>`).
  let saves = 0
  const writtenBy = new Map<string, number>()

  for (const path of ['/api/integrations/*', '/api/connections', '/api/connections/*', '/api/inbox'])
    app.use(path, requireSession)
  for (const path of ['/api/connections', '/api/connections/*'])
    app.use(path, (c, next) => (c.req.method === 'GET' ? next() : requireCsrf(c, next)))

  app.get(routes.catalog.path, (c) => {
    const r = rt(c)
    return c.json(IntegrationId.options.filter((id) => id !== 'peer').map((id) => r.module(id).setup))
  })

  app.get(routes.connectionsList.path, (c) => {
    const r = rt(c)
    return c.json(
      listConns(r)
        .filter((x) => x.integration !== 'peer')
        .map((x) => connectionJson(r, x)),
    ) // peers: the Mac's, never shown here
  })

  app.get(routes.inboxList.path, (c) =>
    c.json(
      listInbox(
        rt(c),
        c.req.query('tab') === 'other' ? 'other' : 'priority',
        c.req.query('state') === 'done' ? 'done' : undefined,
      ),
    ),
  )

  app.post(routes.connectionCreate.path, async (c) => {
    const r = rt(c)
    const raw = await c.req.json().catch(() => null)
    const body = ConnectionCreate.safeParse(raw)
    if (!body.success) return c.json({ error: 'bad_request' }, 400)
    // `advanced` is an extension the shared schema does not carry yet (see PR, Protocol requests).
    const advIn = (raw as { advanced?: unknown }).advanced
    const adv = advIn === undefined ? { success: true as const, data: [] } : AdvancedFilters.safeParse(advIn)
    if (!adv.success) return c.json({ error: 'bad_advanced_filters' }, 400)
    const input = body.data
    if (input.integration === 'peer') return c.json(PEER_REFUSAL, 403)
    const mod = r.module(input.integration)
    if (!integrationEnabled(r, input.integration)) return c.json({ error: 'integration_disabled' }, 403)
    if (countConns(r) >= MAX_CONNECTIONS) return c.json({ error: 'too_many_connections' }, 409)
    const thread = resolveThread(r, mod.setup, input.thread)
    if (!thread) return c.json({ error: 'unknown_thread' }, 400)
    const known = defaultToggles(mod)
    for (const k of Object.keys(input.filters ?? {}))
      if (!(k in known)) return c.json({ error: `unknown filter: ${k.slice(0, 40)}` }, 400)
    const split = splitFields(mod.setup, input.fields ?? {}, true)
    if (!split.ok) return c.json({ error: split.error }, 400)
    // Removal can end the session while the body is arriving.
    const session = getSession(c)
    if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401)
    const made = insertConn(r, {
      integration: input.integration,
      name: input.name,
      thread,
      filters: effectiveToggles(mod, input.filters ?? {}),
      advanced: adv.data,
      extra: split.extra,
      creds: split.secrets,
      setup_device_id: session?.deviceId,
    })
    const done = await provisionOnce(
      r,
      { id: made.id, integration: input.integration },
      mod,
      split.secrets,
      split.extra,
    )
    if (!done.ok) {
      deleteConn(r, made.id)
      return c.json({ error: 'provision_failed', detail: done.error }, 400)
    }
    if (done.forgot.length) {
      const kept = { ...split.secrets }
      for (const k of done.forgot) delete kept[k]
      saveCreds(r, made.id, kept)
      updateConn(r, made.id, { extra: { ...split.extra, ...done.extra, [PROVISIONED]: done.forgot.join(',') } })
    }
    const claims = claimsSecret(r, input.integration)
    const out: RouteRes<'connectionCreate'> = {
      ...connectionJson(r, getConn(r, made.id) as ConnRow),
      hook_url: `${r.services.env.PUBLIC_ORIGIN}/hook/${input.integration}/${made.id}`,
      // Apps Script connections get their secret through /claim, so a pasted script never holds it.
      ...(claims ? { claim_code: issueClaim(r, made.id) } : { secret: made.secret }),
    }
    if (mod.poll) pollSoon(r, made.id)
    return c.json(out, 201)
  })

  app.get(routes.connectionGet.path, (c) => {
    const r = rt(c)
    const conn = getConn(r, c.req.param('id'))
    if (conn?.integration === 'peer') return c.json(PEER_REFUSAL, 403)
    return conn ? c.json(connectionJson(r, conn)) : c.json({ error: 'not_found' }, 404)
  })

  app.patch(routes.connectionPatch.path, async (c) => {
    const r = rt(c)
    const conn = getConn(r, c.req.param('id'))
    if (!conn) return c.json({ error: 'not_found' }, 404)
    if (conn.integration === 'peer') return c.json(PEER_REFUSAL, 403)
    const mod = r.module(conn.integration)
    const raw = await c.req.json().catch(() => null)
    const body = routes.connectionPatch.req.safeParse(raw)
    if (!body.success) return c.json({ error: 'bad_request' }, 400)
    if (!sessionActive(getSession(c))) return c.json({ error: 'unauthorized' }, 401)
    const patch: Parameters<typeof updateConn>[2] = {}
    if (body.data.name) patch.name = body.data.name
    if (body.data.thread) {
      if (!knownThreads(r).has(body.data.thread)) return c.json({ error: 'unknown_thread' }, 400)
      patch.thread = body.data.thread
    }
    if (body.data.status) {
      if (body.data.status === 'active' && !integrationEnabled(r, conn.integration))
        return c.json({ error: 'integration_disabled' }, 403)
      patch.status = body.data.status
      patch.paused_reason = null
      if (body.data.status === 'active' && mod.poll) pollSoon(r, conn.id)
    }
    if (body.data.filters) {
      const known = defaultToggles(mod)
      for (const k of Object.keys(body.data.filters))
        if (!(k in known)) return c.json({ error: `unknown filter: ${k.slice(0, 40)}` }, 400)
      patch.filters = { ...effectiveToggles(mod, conn.filters), ...body.data.filters }
    }
    const advIn = (raw as { advanced?: unknown }).advanced
    if (advIn !== undefined) {
      const adv = AdvancedFilters.safeParse(advIn)
      if (!adv.success) return c.json({ error: 'bad_advanced_filters' }, 400)
      patch.advanced = adv.data
    }
    updateConn(r, conn.id, patch)
    return c.json(connectionJson(r, getConn(r, conn.id) as ConnRow))
  })

  app.delete(routes.connectionDelete.path, (c) => {
    const r = rt(c)
    const gone = getConn(r, c.req.param('id'))
    if (!gone) return c.json({ error: 'not_found' }, 404)
    if (gone.integration === 'peer')
      deletePeerConn(r, gone.id) // also what is still queued for the Mac
    else deleteConn(r, gone.id)
    return c.body(null, 204)
  })

  app.post(routes.connectionRotate.path, (c) => {
    const r = rt(c)
    const conn = getConn(r, c.req.param('id'))
    if (!conn) return c.json({ error: 'not_found' }, 404)
    if (conn.integration === 'peer') return c.json(PEER_REFUSAL, 403)
    const session = getSession(c)
    if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401)
    const secret = rotateSecret(r, conn.id, session?.deviceId ?? null)
    // The new secret of an Apps Script connection reaches a fresh script through its claim code, not this response.
    if (claimsSecret(r, conn.integration)) return c.json({ secret: '', claim_code: issueClaim(r, conn.id) })
    return c.json({ secret })
  })

  app.get(routes.connectionDeliveries.path, (c) => {
    const r = rt(c)
    const conn = getConn(r, c.req.param('id'))
    if (!conn) return c.json({ error: 'not_found' }, 404)
    if (conn.integration === 'peer') return c.json(PEER_REFUSAL, 403)
    const rows = r.services.db
      .prepare('select at, status, reason from hooks_deliveries where conn_id = ? order by id desc limit 20')
      .all(conn.id) as Array<{ at: number; status: number; reason: string | null }>
    return c.json(rows.map((x) => ({ at: r.iso(x.at), status: x.status, ...(x.reason ? { reason: x.reason } : {}) })))
  })

  app.post(routes.connectionCredentials.path, async (c) => {
    const r = rt(c)
    const conn = getConn(r, c.req.param('id'))
    if (!conn) return c.json({ error: 'not_found' }, 404)
    if (conn.integration === 'peer') return c.json(PEER_REFUSAL, 403)
    const mod = r.module(conn.integration)
    const body = routes.connectionCredentials.req.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.json({ error: 'bad_request' }, 400)
    const session = getSession(c)
    if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401)
    const split = splitFields(mod.setup, body.data.fields)
    if (!split.ok) return c.json({ ok: false, detail: split.error })
    const creds = { ...credsFor(r, conn.id), ...split.secrets }
    // A re-pasted vendor signing secret: the old value keeps verifying for 24 h (same grace as a rotated secret).
    const vf = moduleExtras(mod).verifySecretField
    const before = vf ? credsFor(r, conn.id)[vf] : undefined
    if (vf && before && split.secrets[vf] && split.secrets[vf] !== before) {
      creds[PREV_SECRET] = before
      creds[PREV_SECRET_UNTIL] = String(r.now() + OLD_SECRET_GRACE_MS)
    }
    const extra = { ...conn.extra, ...split.extra }
    const already = (extra[PROVISIONED] ?? '').split(',').filter(Boolean) // keys the relay used once and then forgot
    const missing = missingRequired(mod.setup, new Set([...Object.keys(creds), ...Object.keys(extra), ...already]))
    if (missing) return c.json({ ok: false, detail: `${missing} is missing` })
    const order = ++saves
    // Linear and Calendly: use the pasted key once to register the webhook with the vendor, then drop it (spec 7.5).
    const done = await provisionOnce(r, conn, mod, split.secrets, extra)
    if (!done.ok) return c.json({ ok: false, detail: `Could not set up the webhook (${done.error}).` })
    if (!sessionActive(session)) return c.json({ error: 'unauthorized' }, 401)
    for (const k of done.forgot) delete creds[k]
    const priorCreds = credsFor(r, conn.id)
    const priorState = stateOf(r, conn.id)
    const renewed = vf && split.secrets[vf] && split.secrets[vf] !== priorCreds[vf]
    saveCreds(r, conn.id, creds, renewed ? session?.deviceId : null)
    // provisionOnce awaited: keep what is stored now (Slack's bot ids learned meanwhile, a Linear user id typed
    // meanwhile), then only what this save brought on top, never the settings it started from. A setting that a save
    // sent after this one already wrote stays: the owner's last word wins, whichever vendor answer lands last.
    const previous = getConn(r, conn.id)?.extra
    const latest: Record<string, string> = { ...previous }
    const put = (key: string, value: string | undefined) => {
      const slot = `${conn.id}:${key}`
      if ((writtenBy.get(slot) ?? 0) > order) return
      writtenBy.set(slot, order)
      if (value === undefined) delete latest[key]
      else latest[key] = value
    }
    for (const [key, value] of Object.entries({ ...split.extra, ...done.extra })) put(key, value)
    // Clear explicitly emptied webhook mappings so the stored pointer cannot come back. An emptied Linear user id
    // means "the account the API key belongs to" again.
    for (const [key, value] of Object.entries(body.data.fields)) {
      if (value === '' && (key.startsWith('map_') || (mod.setup.id === 'linear' && key === 'user_id')))
        put(key, undefined)
    }
    if (done.forgot.length) latest[PROVISIONED] = [...new Set([...already, ...done.forgot])].join(',')
    // Slack: a new signing secret or bot id may be another app's bot. What was learned from events is learned again
    // (an id set in this save stays); a stale id would refuse every event as other_bot.
    if (
      mod.setup.id === 'slack' &&
      (split.extra.bot_user_id || (vf && split.secrets[vf] && split.secrets[vf] !== before))
    ) {
      delete latest.bot_app_id
      delete latest.team_id // learned again with the bot
      if (!split.extra.bot_user_id) delete latest.bot_user_id
      latest.bot_relearn_at = String(r.now()) // the owner side holds bots back again while it relearns (identity.ts)
    }
    // Resume only when the pause this save started with is still the current one; a status change made while the
    // vendor call was pending (a pause confirmed to the user) stays.
    const now = getConn(r, conn.id)
    const unchanged = !now || (now.status === conn.status && now.paused_reason === conn.paused_reason)
    updateConn(r, conn.id, {
      extra: latest,
      ...(unchanged ? { status: conn.status === 'paused' ? 'active' : conn.status, paused_reason: null } : {}),
    })
    if (!mod.poll) return c.json({ ok: true })
    pollSoon(r, conn.id, conn.integration === 'rss' && latest.feed_url !== previous?.feed_url)
    const out = await pollAndCount(r, getConn(r, conn.id) as ConnRow)
    if (out.ok) return c.json({ ok: true, detail: `Connected. ${out.count} new item(s).` })
    const stored = Object.keys(creds).length > 0 && JSON.stringify(credsFor(r, conn.id)) === JSON.stringify(creds)
    const replaced =
      stored && Object.keys(priorCreds).length > 0 && JSON.stringify(priorCreds) !== JSON.stringify(creds)
    // Any failure but a refusal passes by itself, so a replacement stays. A first key (or the same one again) stays only
    // when the vendor is busy: another error may be about what was typed beside it, a wrong Jira site. It must be ok:
    // true, or the wizard takes the connection for an unsaved draft and deletes it when it is left.
    const busy = /too many requests|answered (429|5\d\d)\b/.test(out.error)
    if (stored && !out.refused && (replaced || busy))
      return c.json({
        ok: true,
        detail: `Your key is saved but not checked yet (${out.error}). Talos tries again by itself. If the key is refused later, paste a key again.`,
      })
    if (!replaced) return c.json({ ok: false, detail: out.error })
    // A replacement the vendor refuses must not displace a credential that was working: put the prior credentials and
    // schedule back, unless another save landed meanwhile.
    saveCreds(r, conn.id, priorCreds)
    saveState(r, conn.id, priorState, null)
    return c.json({ ok: false, detail: `${out.error}. Talos uses your old key again.` })
  })

  app.post(routes.connectionTest.path, async (c) => {
    const r = rt(c)
    const conn = getConn(r, c.req.param('id'))
    if (!conn) return c.json({ error: 'not_found' }, 404)
    if (conn.integration === 'peer') return c.json(PEER_REFUSAL, 403)
    const mod = r.module(conn.integration)
    if (!integrationEnabled(r, conn.integration))
      return c.json({ ok: false, detail: 'This integration is switched off.' })
    if (mod.poll) {
      const out = await pollAndCount(r, conn, { join: true })
      return c.json(
        out.ok ? { ok: true, detail: `Checked just now. ${out.count} new item(s).` } : { ok: false, detail: out.error },
      )
    }
    const sample = moduleExtras(mod).sample
    if (!sample)
      return c.json({
        ok: false,
        detail: 'This connection cannot send itself a test. Do the thing in the app instead.',
      })
    // A synthesized, correctly signed event through the same pipeline a real one takes.
    const body = new TextEncoder().encode(
      JSON.stringify(
        sample({
          id: conn.id,
          integration: conn.integration,
          thread: conn.thread,
          work: mod.setup.category === 'work',
          extra: conn.extra,
        }),
      ),
    )
    const secret = secretsFor(r, conn.id)[0] as string
    const headers = {
      'content-type': 'application/json',
      ...signStandard({ secret, id: `test_${crypto.randomUUID()}`, timestampS: Math.floor(r.now() / 1000), body }),
    }
    const res = await handleHookRequest(r, {
      integration: conn.integration,
      connId: conn.id,
      headers,
      url: `${r.services.env.PUBLIC_ORIGIN}/hook/${conn.integration}/${conn.id}`,
      ip: 'self',
      declaredLength: body.length,
      readBody: async () => body,
    })
    await idle(r)
    return c.json(res.status === 200 ? { ok: true } : { ok: false, detail: `The test was refused (${res.status}).` })
  })

  return app
}
