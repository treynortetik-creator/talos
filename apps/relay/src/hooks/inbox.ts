// Inbox list and state (spec 7.3): Priority = high + normal, Other = low; `inbox.update` from the app or the agent;
// snoozed items wake up on their own.
import type { FrameOf, InboxItemT } from '@talos-app/protocol'
import { frame, stripInternal } from './route.ts'
import {
  DAY_MS,
  type EventRow,
  EXPIRES_SOON_MS,
  eventOf,
  type HooksRuntime,
  MAX_SNOOZE_MS,
  newItemKeepMs,
  OLD_NEW_CAP,
} from './types.ts'

const LIST_LIMIT = 200

export function itemOf(
  rt: HooksRuntime,
  row: Pick<
    EventRow,
    'event_id' | 'event_json' | 'event_enc' | 'priority' | 'state' | 'snooze_until' | 'agent_summary' | 'card_id'
  >,
): InboxItemT {
  const e = stripInternal(eventOf(rt, row))
  return {
    ...e,
    priority: row.priority,
    state: row.state,
    ...(row.snooze_until ? { snooze_until: row.snooze_until } : {}),
    ...(row.agent_summary ? { agent_summary: row.agent_summary } : {}),
    ...(row.card_id ? { card_id: row.card_id } : {}),
  }
}

/** `state: 'done'` is the Done view: finished items of either tab, newest first. Everything else excludes done. */
export function listInbox(rt: HooksRuntime, tab: 'priority' | 'other', state?: 'done') {
  const { db } = rt.services
  const priority = "priority in ('high', 'normal')"
  const other = "priority = 'low'"
  const prio = tab === 'priority' ? priority : other
  const needsAttention = "state in ('new', 'read')"
  const count = (where: string) =>
    (db.prepare(`select count(*) as n from hooks_events where ${where}`).get() as { n: number }).n
  const attentionCounts = {
    priority: count(`${needsAttention} and ${priority}`),
    other: count(`${needsAttention} and ${other}`),
  }
  // Truncation covers both groups in the requested list, including snoozes that the badges exclude.
  const nonDoneCount = state === 'done' ? 0 : count(`state != 'done' and ${prio}`)

  // The tabs show open items and Home's Up next shows snoozes. Limit each before merging them newest first.
  // Two more groups, or an old item behind LIST_LIMIT newer ones could not be reached: the new ones about to be deleted, and
  // those that changed last (opening one of the first group must not take it away).
  const newest = (where: string, order = 'ts desc, event_id desc') =>
    `select * from hooks_events where ${where} order by ${order} limit ?`
  const keptFrom = 'coalesce(woke_at, created_at)'
  const soon = rt.now() - newItemKeepMs(rt.services.env.BUFFER_DAYS) + EXPIRES_SOON_MS
  const expiring = (row: EventRow) => row.state === 'new' && !row.work && (row.woke_at ?? row.created_at) < soon
  const rows = (
    state === 'done'
      ? db.prepare(newest("state = 'done'")).all(LIST_LIMIT + 1)
      : db
          .prepare(
            `select * from (${newest(`${needsAttention} and ${prio}`)})
             union
             select * from (${newest(`state = 'snoozed' and ${prio}`)})
             union
             select * from (${newest(`state = 'new' and work = 0 and ${keptFrom} < ? and ${prio}`, keptFrom)})
             union
             select * from (${newest(`${needsAttention} and woke_at is not null and ${prio}`, 'woke_at desc')})
             order by ts desc, event_id desc`,
          )
          .all(LIST_LIMIT, LIST_LIMIT, soon, LIST_LIMIT, LIST_LIMIT)
  ) as EventRow[]
  const truncated = state === 'done' ? rows.length > LIST_LIMIT : nonDoneCount > rows.length
  if (state === 'done' && truncated) rows.pop()
  const old = rt.now() - rt.services.env.BUFFER_DAYS * DAY_MS
  const full = state !== 'done' && count(`state = 'new' and work = 0 and created_at < ${old}`) >= OLD_NEW_CAP
  // Both tabs: the app loads one at a time and still warns about the other.
  const aging = (where: string) => count(`state = 'new' and work = 0 and ${keptFrom} < ${soon} and ${where}`)
  const going = state === 'done' ? { priority: 0, other: 0 } : { priority: aging(priority), other: aging(other) }
  let unreadable = 0
  return {
    items: rows.flatMap((row) => {
      try {
        return [{ ...itemOf(rt, row), ...(expiring(row) ? { expires_soon: true } : {}) }]
      } catch (err) {
        // One item that no longer opens is reported and left out; the rest of the inbox still loads.
        unreadable++
        rt.services.log.error(
          { event: row.event_id, err: err instanceof Error ? err.name : 'error' },
          'inbox item unreadable; left out',
        )
        return []
      }
    }),
    counts: attentionCounts,
    ...(truncated ? { truncated: true } : {}),
    ...(unreadable > 0 ? { unreadable } : {}),
    ...(full ? { full: true } : {}),
    ...(going.priority + going.other > 0 ? { expiring: going } : {}),
  }
}

type Who = 'app' | 'bridge'

/** Applies an `inbox.update` and tells every app. The app may change state, snooze and priority; the agent also the summary and card. */
export async function applyInboxUpdate(
  rt: HooksRuntime,
  f: FrameOf<'inbox.update'>,
  who: Who,
): Promise<boolean | { skipped: Record<string, unknown> }> {
  const { db, bus } = rt.services
  const row = db.prepare('select * from hooks_events where event_id = ?').get(f.event_id) as EventRow | undefined
  if (!row) return false
  // A change that waits on a state (a read on open) is dropped once another device has moved the item on. The caller gets the
  // row's current state to tell the sender; nothing is written or broadcast.
  if (f.if_state && row.state !== f.if_state)
    return {
      skipped: frame(rt, 'inbox.update', {
        event_id: f.event_id,
        state: row.state,
        ...(row.state === 'snoozed' && row.snooze_until ? { snooze_until: row.snooze_until } : {}),
      }),
    }
  const sets: string[] = []
  const args: unknown[] = []
  const out: Record<string, unknown> = { event_id: f.event_id }
  if (f.state) {
    if (f.state === 'snoozed') {
      const until = f.snooze_until ? Date.parse(f.snooze_until) : Number.NaN
      if (Number.isNaN(until) || until <= rt.now()) return false // a snooze needs a future wake-up time
      sets.push('state = ?', 'snooze_until = ?')
      args.push('snoozed', f.snooze_until)
      out.state = 'snoozed'
      out.snooze_until = f.snooze_until
    } else {
      sets.push('state = ?', 'snooze_until = ?')
      args.push(f.state, null)
      // A work item's days start again only out of a snooze: opening it must not keep it past what the owner was told.
      if (row.work ? row.state === 'snoozed' : row.state !== f.state) {
        // Handled, reopened or taken out of its snooze: retention starts again, so an old item does not go as it is opened.
        sets.push('woke_at = ?')
        args.push(rt.now())
      }
      out.state = f.state
    }
  }
  if (f.priority) {
    sets.push('priority = ?')
    args.push(f.priority)
    out.priority = f.priority
  }
  if (who === 'bridge') {
    if (f.agent_summary !== undefined) {
      sets.push('agent_summary = ?')
      args.push(f.agent_summary)
      out.agent_summary = f.agent_summary
    }
    if (f.card_id) {
      sets.push('card_id = ?')
      args.push(f.card_id)
      out.card_id = f.card_id
    }
  }
  if (sets.length === 0) return false
  db.prepare(`update hooks_events set ${sets.join(', ')} where event_id = ?`).run(...args, f.event_id)
  await bus.toApps(frame(rt, 'inbox.update', out), { durable: true })
  return true
}

/**
 * Snoozed items whose time has come become `new` again, and retention (`purge`) counts from then. A snooze that ends later than
 * MAX_SNOOZE_MS from now is cut to that, and the apps are told the new time.
 */
export async function wakeSnoozed(rt: HooksRuntime): Promise<number> {
  const { db, bus } = rt.services
  const due = db.prepare("select event_id, snooze_until from hooks_events where state = 'snoozed'").all() as Array<{
    event_id: string
    snooze_until: string | null
  }>
  let n = 0
  for (const r of due) {
    const until = r.snooze_until ? Date.parse(r.snooze_until) : Number.NaN
    if (until > rt.now() && until <= rt.now() + MAX_SNOOZE_MS) continue
    // Tell the apps first (once per deadline), then wake the row. A failed durable send leaves the row snoozed, so the next tick
    // sends it again; the once key makes a send that did commit a no-op. The broadcast awaits between the check and the update; an app change there leaves the update a no-op.
    const still = db
      .prepare("select 1 from hooks_events where event_id = ? and state = 'snoozed' and snooze_until is ?")
      .get(r.event_id, r.snooze_until)
    if (!still) continue // the app changed it meanwhile
    if (until > rt.now()) {
      const latest = rt.iso(rt.now() + MAX_SNOOZE_MS)
      db.prepare('update hooks_events set snooze_until = ? where event_id = ?').run(latest, r.event_id)
      await bus.toApps(frame(rt, 'inbox.update', { event_id: r.event_id, state: 'snoozed', snooze_until: latest }), {
        durable: true,
      })
      continue
    }
    await bus.toApps(frame(rt, 'inbox.update', { event_id: r.event_id, state: 'new' }), {
      durable: true,
      once: `snooze-wake:${r.event_id}:${r.snooze_until ?? ''}`,
    })
    const res = db
      .prepare(
        "update hooks_events set state = 'new', snooze_until = null, woke_at = ? where event_id = ? and state = 'snoozed' and snooze_until is ?",
      )
      .run(rt.now(), r.event_id, r.snooze_until)
    if (!res.changes) continue
    n++
  }
  return n
}
