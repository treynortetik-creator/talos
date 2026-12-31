// One HooksRuntime per RelayServices, plus the periodic tick (spec 7.1 pollers, 7.3 retention, 7.4 digest).
import { catalog, type IntegrationModule } from '@talos-app/integrations'
import type { IntegrationIdT } from '@talos-app/protocol'
import { findRuntime } from '../core/runtime.ts'
import type { RelayServices } from '../services.ts'
import { flushDigest } from './digest.ts'
import { sealLegacyEvents } from './event-seal.ts'
import { wakeSnoozed } from './inbox.ts'
import { idle, kick } from './ingest.ts'
import { purgePeerFrames } from './peer.ts'
import { sweepPeerLinks } from './peer-link.ts'
import { pollDue } from './poller.ts'
import { deliverPending, dropPassthrough, markDelivered, notifyNewItems } from './route.ts'
import {
  DAY_MS,
  type EventRow,
  type HooksRuntime,
  newItemKeepMs,
  OLD_NEW_CAP,
  passthroughHoldMs,
  type RuntimeOptions,
} from './types.ts'

const runtimes = new WeakMap<RelayServices, HooksRuntime & { timer?: unknown; stopped?: boolean }>()

/** Builds (and remembers) the runtime for a set of services. Tests call this with options; production uses defaults. */
export function createRuntime(services: RelayServices, opts: RuntimeOptions = {}): HooksRuntime {
  const rt: HooksRuntime = {
    services,
    opts,
    module: (id: IntegrationIdT): IntegrationModule => opts.modules?.[id] ?? catalog[id],
    now: () => services.clock.now(),
    iso: (ms: number) => new Date(ms).toISOString(),
  }
  runtimes.set(services, rt)
  return rt
}

export function runtimeFor(services: RelayServices): HooksRuntime {
  return runtimes.get(services) ?? createRuntime(services)
}

/**
 * A passthrough (work) event is dropped for good only when the Mac has it (`markDelivered`, when the Mac acks the frame) or when
 * it has waited a week without the Mac taking it (`PASSTHROUGH_HOLD_MS`); an hour asleep drops nothing. A quiet-window event
 * is held the same way: it is a week from when it was stored, whether or not its digest went out. When the raw store is full
 * (ingest.ts), a new delivery is refused with 429 so the sender retries; nothing held is dropped to make room.
 */
export function sweepPassthrough(rt: HooksRuntime): number {
  const { db, env } = rt.services
  const cutoff = rt.now() - passthroughHoldMs(env.BUFFER_DAYS)
  const pending = db.prepare("select substr(key, 5) from hooks_dedup where key glob 'ack:*'").pluck().all() as string[]
  let failure: { err: unknown } | undefined
  for (const frameId of pending) {
    try {
      markDelivered(rt, frameId)
    } catch (err) {
      failure ??= { err }
    }
  }
  const cleanup = db.transaction(() => {
    const rows = db
      .prepare(
        `select event_id, raw_id, thread, created_at from hooks_events
         where passthrough = 1 and (delivered_at is not null or created_at <= ?)`,
      )
      .all(cutoff) as Array<Pick<EventRow, 'event_id' | 'raw_id' | 'thread' | 'created_at'>>
    for (const r of rows) dropPassthrough(rt, r)
    return rows.length
  })
  let count = 0
  try {
    count = cleanup()
  } catch (err) {
    failure ??= { err }
  }
  if (failure) throw failure.err
  return count
}

/**
 * Retention: dedup keys, events and raw payloads past BUFFER_DAYS, deliveries past 7 days. An event nobody has opened stays 30
 * days (OLD_NEW_CAP of them at most), and a snoozed one until it wakes (at most MAX_SNOOZE_MS). Its days are counted again from
 * its last change. Its raw payload still goes on time. A work event gets none of the longer stay: the owner was told
 * BUFFER_DAYS when turning the tool on.
 */
export function purge(rt: HooksRuntime): void {
  const { db, env } = rt.services
  const now = rt.now()
  const keep = now - env.BUFFER_DAYS * DAY_MS
  db.prepare('delete from hooks_dedup where expires_at <= ?').run(now)
  db.prepare(
    `delete from hooks_events where created_at < ?
       and passthrough = 0 and state != 'snoozed' and coalesce(woke_at, created_at) < iif(state = 'new' and work = 0, ?, ?)`,
  ).run(keep, now - newItemKeepMs(env.BUFFER_DAYS), keep)
  db.prepare(
    `delete from hooks_events where event_id in (
       select event_id from hooks_events where created_at < ? and state = 'new' and work = 0
       order by coalesce(woke_at, created_at) desc, rowid desc limit -1 offset ?)`,
  ).run(keep, OLD_NEW_CAP)
  db.prepare("delete from hooks_inbound where received_at < ? and state != 'pending'").run(keep)
  db.prepare('delete from hooks_deliveries where at < ?').run(now - 7 * DAY_MS)
  db.prepare('delete from hooks_claims where expires_at < ?').run(now - DAY_MS)
  db.prepare('delete from hooks_poll_state where conn_id not in (select id from hooks_connections)').run()
  purgePeerFrames(rt)
  sweepPeerLinks(rt)
}

/** Everything that happens on a clock rather than on a request. Safe to call at any time and from tests. */
export async function tick(rt: HooksRuntime): Promise<void> {
  // Plain event text from before sealing, or from an older build still running at a deploy. A failure here is logged and
  // must not skip delivery, the digest, the sweep or the purge below.
  try {
    sealLegacyEvents(rt.services)
  } catch (err) {
    rt.services.log.error({ err: err instanceof Error ? err.name : 'error' }, 'sealing stored hook events failed')
  }
  // Each step runs whatever an earlier one did; the first failure is rethrown at the end for the caller to log.
  let failure: { err: unknown } | undefined
  const step = async (run: () => unknown): Promise<void> => {
    try {
      await run()
    } catch (err) {
      failure ??= { err }
    }
  }
  await step(() => kick(rt)) // recovery: rows that were written but not processed when the process last died
  await step(() => pollDue(rt))
  await step(() => idle(rt))
  await step(async () => {
    const sent = await deliverPending(rt) // events stored but not yet sent (crash or failed send)
    if (sent.pushThread) await notifyNewItems(rt, sent.pushThread)
  })
  await step(() => wakeSnoozed(rt))
  await step(() => flushDigest(rt))
  await step(() => sweepPassthrough(rt))
  await step(() => purge(rt))
  if (failure) throw failure.err
}

const TICK_MS = 30_000

/** Starts the recurring tick on the services' clock. */
export function startTicking(rt: HooksRuntime): void {
  const { clock, log } = rt.services
  const slot = runtimes.get(rt.services) as HooksRuntime & { timer?: unknown; stopped?: boolean }
  // Most of the tick is recovery and retention. A removed connection can still have work, so check all its
  // queues too. Stop at the first row and pick up writes from an overlapping deploy.
  const work = rt.services.db.prepare(`
    select 1 from hooks_connections union all select 1 from hooks_events union all select 1 from hooks_inbound
    union all select 1 from hooks_dedup union all select 1 from hooks_deliveries union all select 1 from hooks_claims
    union all select 1 from hooks_poll_state union all select 1 from hooks_peer_frames union all select 1 from hooks_peer_links
    limit 1`)
  const loop = async () => {
    if (slot.stopped) return
    try {
      if (work.get()) await tick(rt)
    } catch (err) {
      log.error({ err: err instanceof Error ? err.name : 'error' }, 'hooks tick failed')
    } finally {
      if (!slot.stopped) slot.timer = clock.setTimeout(loop, TICK_MS)
    }
  }
  slot.timer = clock.setTimeout(loop, 1000)
  findRuntime(rt.services)?.onStop(() => stopTicking(rt.services))
}

export function stopTicking(services: RelayServices): void {
  const slot = runtimes.get(services) as (HooksRuntime & { timer?: unknown; stopped?: boolean }) | undefined
  if (!slot) return
  slot.stopped = true
  if (slot.timer !== undefined) services.clock.clearTimeout(slot.timer)
}
