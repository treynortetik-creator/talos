// Nyx sign-in for the Memory view, relay side. The Mac registers a pending sign-in (`nyx.connect`); Nyx then sends the owner's
// browser to GET /oauth/nyx, and the relay passes the code on, once, to the Mac that asked. The state is the only credential of
// that route. The relay never stores or logs the code, and never holds the PKCE verifier or a token.
import { createHash } from 'node:crypto'
import { NYX_PENDING_MAX, NYX_PENDING_TTL_MS, NYX_READ_FEATURE, NYX_STATE_RE } from '@talos-app/protocol'
import type { Context } from 'hono'
import { Hono } from 'hono'
import type { AppEnv, RelayServices } from '../services.ts'
import { runtimeOf } from './runtime.ts'

const hash = (state: string) => createHash('sha256').update(state).digest('hex')

type Pending = { workspace: string; issuer: string }

/** Deletes expired rows. */
function sweep(services: RelayServices): void {
  services.db.prepare('delete from core_nyx_pending where expires_at <= ?').run(services.clock.now())
}

/** Removes and returns the row for this state if it is still valid: a state works once, and never after it expires. */
function take(services: RelayServices, state: string): Pending | undefined {
  const { db } = services
  return db.transaction((): Pending | undefined => {
    sweep(services)
    return db
      .prepare('delete from core_nyx_pending where state_hash = ? returning workspace, issuer')
      .get(hash(state)) as Pending | undefined
  })()
}

/** The Mac's `nyx.connect`: only from a Mac that listed nyx-read/1, one row per state, a few per workspace. */
export function registerNyxSignIn(services: RelayServices): void {
  services.bus.onBridgeFrame('nyx.connect', (f, ctx) => {
    const refuse = (code: string, message: string) => ctx.reply({ type: 'error', ref: f.id, code, message })
    if (!runtimeOf(services).hub.bridgeFeatures.has(NYX_READ_FEATURE))
      return refuse('capability_missing', 'nyx-read/1 not listed')
    const { db } = services
    const now = services.clock.now()
    const err = db.transaction((): [string, string] | null => {
      sweep(services)
      const h = hash(f.state)
      if (db.prepare('select 1 from core_nyx_pending where state_hash = ?').get(h))
        return ['bad_frame', 'state already in use']
      const n = db.prepare('select count(*) as n from core_nyx_pending where workspace = ?').get(ctx.keyId) as {
        n: number
      }
      if (n.n >= NYX_PENDING_MAX) return ['rate_limited', 'too many sign-ins waiting']
      db.prepare(
        'insert into core_nyx_pending (state_hash, workspace, consumer, client_id, issuer, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?)',
      ).run(h, ctx.keyId, f.consumer, f.client_id, f.issuer, now, now + NYX_PENDING_TTL_MS)
      return null
    })()
    if (err) refuse(err[0], err[1])
  })
}

// Fixed pages: nothing from the request is ever put into them.
const page = (c: Context<AppEnv>, status: 200 | 400 | 405 | 503, text: string) =>
  c.body(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Talos</title><p>${text}</p>`,
    status,
    {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    },
  )
const FAILED = 'That sign-in did not finish. Go back to Talos and try again.'

/** GET /oauth/nyx: the browser's return from Nyx. */
export async function nyxCallback(c: Context<AppEnv>) {
  // Hono serves HEAD from a GET route: anything but a real GET must not spend the state or pass a code on
  if (c.req.method !== 'GET') return page(c, 405, FAILED)
  const services = c.get('services')
  const state = c.req.query('state') ?? ''
  if (!NYX_STATE_RE.test(state)) return page(c, 400, FAILED)
  const row = take(services, state) // spent now, whatever else is wrong
  if (!row) return page(c, 400, FAILED)
  const code = c.req.query('code') ?? ''
  if (c.req.query('error') !== undefined || code === '' || code.length > 2000 || c.req.query('iss') !== row.issuer)
    return page(c, 400, FAILED)
  const hub = runtimeOf(services).hub
  if (!hub.bridgeOnline())
    return page(c, 503, 'Talos could not reach your computer. Open Talos there and sign in again.')
  // a row made under another key is not this Mac's: nothing is passed on
  if (hub.bridgeKeyId() !== row.workspace || !hub.bridgeFeatures.has(NYX_READ_FEATURE)) return page(c, 400, FAILED)
  await services.bus.toBridge({ type: 'nyx.callback', state, code, iss: row.issuer }, { durable: false })
  return page(c, 200, 'Done. Return to Talos.')
}

/** The one public route of this module; mounted by buildApp (routes.ts). */
export const nyxRoutes = new Hono<AppEnv>().get('/oauth/nyx', nyxCallback)
