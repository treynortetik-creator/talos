// Pollers (Jira later, GitHub notifications, RSS): a jittered schedule with persisted cursors. Ten failures in a row
// drop a system item in the Inbox (spec 7.1). Only a poll the owner must repair (PollNeedsOwner) then pauses the connection.
import { type PollContext, PollNeedsOwner } from '@talos-app/integrations'
import { newId } from '@talos-app/protocol'
import { ingestPolled, integrationEnabled } from './ingest.ts'
import { type RouteInput, routeEvents } from './route.ts'
import { addDelivery, credsFor, getConn, listConns, updateConn } from './store.ts'
import { type ConnRow, type HooksRuntime, POLL_PAUSE_AFTER } from './types.ts'

type InFlight = { token: symbol; done: Promise<PollOutcome> }
const running = new WeakMap<HooksRuntime, Map<string, InFlight>>()
const BACKOFF_CAP_S = 3600

type PollState = { cursor: string | null; next_at: number; fail_count: number }

export function stateOf(rt: HooksRuntime, id: string): PollState & { last_error: string | null } {
  const r = rt.services.db
    .prepare('select cursor, next_at, fail_count, last_error from hooks_poll_state where conn_id = ?')
    .get(id) as ReturnType<typeof stateOf> | undefined
  return r ?? { cursor: null, next_at: 0, fail_count: 0, last_error: null }
}

/** Writes the schedule for a connection that still exists; a deleted one gets no row back. */
export function saveState(rt: HooksRuntime, id: string, s: PollState, lastError: string | null): void {
  rt.services.db
    .prepare(
      `insert into hooks_poll_state (conn_id, cursor, next_at, fail_count, last_error)
       select ?, ?, ?, ?, ? where exists (select 1 from hooks_connections where id = ?)
       on conflict(conn_id) do update set cursor = excluded.cursor, next_at = excluded.next_at,
         fail_count = excluded.fail_count, last_error = excluded.last_error`,
    )
    .run(id, s.cursor, s.next_at, s.fail_count, lastError, id)
}

/** Resets the schedule so the next tick polls (used when a connection is resumed or its credentials change). */
export function pollSoon(rt: HooksRuntime, id: string, resetCursor = false): void {
  const s = stateOf(rt, id)
  if (resetCursor) running.get(rt)?.delete(id)
  saveState(rt, id, { cursor: resetCursor ? null : s.cursor, next_at: 0, fail_count: 0 }, null)
}

function scrub(message: string, secrets: Record<string, string>): string {
  let m = message
  for (const v of Object.values(secrets)) if (v.length >= 6) m = m.split(v).join('***')
  return m.replace(/\s+/g, ' ').slice(0, 120)
}

/** `refused`: only the owner can repair it (PollNeedsOwner, a key the vendor turns down); without it the failure passes by itself. */
export type PollOutcome = { ok: true; count: number } | { ok: false; error: string; refused: boolean }

/**
 * One poll of one connection. Never throws. While a poll of the connection is already running, a second call returns at once
 * with nothing found, unless it passes `join` (Test): it then waits for the running poll and reports that poll's outcome.
 */
export function pollConnection(
  rt: HooksRuntime,
  conn: ConnRow,
  opts: { join?: boolean; scheduled?: boolean } = {},
): Promise<PollOutcome> {
  const mod = rt.module(conn.integration)
  if (!mod.poll || !integrationEnabled(rt, conn.integration)) return Promise.resolve({ ok: true, count: 0 })
  const active = running.get(rt) ?? new Map<string, InFlight>()
  running.set(rt, active)
  const inFlight = active.get(conn.id)
  if (inFlight) return opts.join ? inFlight.done : Promise.resolve({ ok: true, count: 0 })
  const token = Symbol()
  // Registered before the poll starts: a poll that fails before its first await still finds its entry to remove.
  const entry: InFlight = { token, done: Promise.resolve({ ok: true, count: 0 }) }
  active.set(conn.id, entry)
  entry.done = pollOnce(rt, conn, active, token, opts.scheduled === true)
  return entry.done
}

async function pollOnce(
  rt: HooksRuntime,
  conn: ConnRow,
  active: Map<string, InFlight>,
  token: symbol,
  scheduled: boolean,
): Promise<PollOutcome> {
  const mod = rt.module(conn.integration)
  // A scheduled poll also stops counting once the owner paused the connection: its late answer must not reach the Inbox, and
  // the saved cursor stays where it was so a resume fetches the same items.
  const owned = () => active.get(conn.id)?.token === token && getConn(rt, conn.id) !== null
  const current = () => owned() && (!scheduled || getConn(rt, conn.id)?.status === 'active')
  let secrets: Record<string, string> = {}
  let opened = false
  let state: ReturnType<typeof stateOf> = { cursor: null, next_at: 0, fail_count: 0, last_error: null }
  try {
    // Read inside the try: a stored credential that cannot be opened is a failed poll, and the connection must leave the running set.
    state = stateOf(rt, conn.id)
    secrets = credsFor(rt, conn.id)
    opened = true
    const ctx: PollContext = {
      cursor: state.cursor,
      secrets,
      extra: conn.extra,
      now: rt.now(),
      fetch: rt.opts.fetch ?? globalThis.fetch,
    }
    const res = await (mod.poll as NonNullable<typeof mod.poll>)(ctx)
    if (!current()) return { ok: true, count: 0 }
    const stored = await ingestPolled(rt, conn, res.deliveries)
    if (!current()) return { ok: true, count: stored }
    if (stored > 0) {
      // Poll deliveries are logged by persistRaw; a truncated page is noted once so the owner can see it.
      if (res.truncated) addDelivery(rt, conn.id, 200, 'truncated')
    }
    const jitter = 1 + (rt.opts.random ?? Math.random)() * 0.2
    saveState(
      rt,
      conn.id,
      { cursor: res.cursor, next_at: rt.now() + Math.ceil(res.nextInS * jitter * 1000), fail_count: 0 },
      null,
    )
    return { ok: true, count: stored }
  } catch (err) {
    const msg = scrub(err instanceof Error ? err.message : 'poll failed', secrets)
    const failed = { ok: false as const, error: msg, refused: err instanceof PollNeedsOwner }
    // Paused while it ran: nothing is saved, but a Test that joined this poll still hears the provider's failure.
    if (!current()) return owned() ? failed : { ok: true, count: 0 }
    const fails = state.fail_count + 1
    const backoff = Math.min(BACKOFF_CAP_S, 2 ** Math.min(fails, 12) * 30)
    saveState(rt, conn.id, { cursor: state.cursor, next_at: rt.now() + backoff * 1000, fail_count: fails }, msg)
    rt.services.log.warn({ conn: conn.id, integration: conn.integration, fails }, 'poll failed')
    // The same refusal twice: one stray refusal at the end of a long outage does not pause the connection.
    // A stored credential that cannot be opened is the owner's to repair too.
    if (fails >= POLL_PAUSE_AFTER && (failed.refused || !opened) && state.last_error === msg)
      await pauseAfterFailures(rt, conn, msg)
    else if (fails === POLL_PAUSE_AFTER) await tellKeepsTrying(rt, conn)
    return failed
  } finally {
    if (active.get(conn.id)?.token === token) active.delete(conn.id)
  }
}

async function pauseAfterFailures(rt: HooksRuntime, conn: ConnRow, msg: string): Promise<void> {
  const hint = /\b40[13]\b/.test(msg) ? 'Re-paste the token.' : 'Open the connection to fix it.'
  updateConn(rt, conn.id, { status: 'paused', paused_reason: `poll_failed: ${msg}` })
  const title = `${rt.module(conn.integration).setup.name} polling paused`
  await tellOwner(rt, conn, title, `${title}: ${msg}. ${hint}`)
}

/** Told once per outage: the count passes POLL_PAUSE_AFTER only once until a poll works again. */
async function tellKeepsTrying(rt: HooksRuntime, conn: ConnRow): Promise<void> {
  const title = `${rt.module(conn.integration).setup.name} can't be reached right now`
  const rest = "Talos keeps trying about once an hour, so you don't have to turn it on again."
  await tellOwner(rt, conn, title, `${title}. ${rest}`)
}

async function tellOwner(rt: HooksRuntime, conn: ConnRow, title: string, summary: string): Promise<void> {
  const event = {
    id: newId('e'),
    source: conn.integration,
    connection: conn.id,
    kind: 'generic.event',
    title,
    summary: summary.slice(0, 280),
    actor: { name: 'Talos' },
    ts: rt.iso(rt.now()),
    thread: conn.thread,
    work: rt.module(conn.integration).setup.category === 'work',
    priority: 'high' as const,
    // The Mac shows an event with this mark in the main thread (apps/bridge/src/inbound-events.ts).
    dedup_key: `system:poll_paused:${conn.id}:${rt.now()}`,
  }
  await routeEvents(rt, [{ event, rawId: null } satisfies RouteInput])
}

/** Polls every active connection whose time has come. */
export async function pollDue(rt: HooksRuntime): Promise<void> {
  for (const c of listConns(rt)) {
    const mod = rt.module(c.integration)
    if (!mod.poll || c.status !== 'active') continue
    if (!integrationEnabled(rt, c.integration)) continue // the global kill switch AND this integration's own flag
    const fresh = getConn(rt, c.id)
    if (fresh?.status !== 'active') continue
    if (stateOf(rt, c.id).next_at > rt.now()) continue
    await pollConnection(rt, fresh, { scheduled: true })
  }
}
