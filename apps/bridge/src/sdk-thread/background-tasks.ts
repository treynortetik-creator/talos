// The background tasks a session's child has running (issue 1660, the lead's idle-park rule): a session whose child still runs a task of
// its own (a command Claude started in the background, a command moved there, a subagent run in the background) is not idle-parked,
// since parking ends the child's process group and the task with it. The idle park comes again from the moment the last task ends.
//
// Which signal: the SDK's `background_tasks_changed` message, a full list of the live tasks sent whenever membership changes. It
// replaces what was known, so a missed start or end cannot leave a task stuck, which pairing `task_started` with `task_notification`
// can. Ambient tasks (watchers, housekeeping) are not activity and are left out, as the SDK says hosts should. A CLI that never sends
// the list is read from the edges instead (`task_started` with `is_backgrounded`, `task_updated`'s `is_backgrounded` and ended
// statuses, `task_notification`); once the list has come, the edges are ignored. Everything is per child: a new child starts with none.
//
// Safety: a task whose end is never reported must not hold a session for ever. The hold lasts at most BACKGROUND_TASK_CEILING_MS from
// when it began (the first idle fire that found a live task), not from the last frame: frames about other tasks, an ambient or a
// foreground one, would push a ceiling counted from them back for ever. The hold ends when the list empties. Six hours is the longest wait the worker
// limit wait already uses (worker-limit-wait.ts). After it the idle park happens as it always did.

import { oneLine } from '@talos-app/protocol'
import type { Clock, SdkMessage } from './port.ts'
import { clearTimer, type Rec, staysUp } from './rec.ts'

/** The longest the idle park is put off for a task, counted from the start of the hold (ms). */
export const BACKGROUND_TASK_CEILING_MS = 6 * 3_600_000
/** How long after its last task ended (or its turn, if later) a session is kept from the live cap: Claude then starts a turn to report it. */
export const REPORT_GRACE_MS = 60_000

/**
 * `since`: when the hold began (the first idle fire that found a live task); null: no hold. `ended`: when the last task ended, and the
 * turn that was the latest then (its start stamp); null: none ended, or one runs again.
 */
type Seen = {
  gen: number
  level: boolean
  /** A repeated list or description change keeps each live task's original start. */
  ids: Map<string, { name: string; startedAt: number }>
  since: number | null
  ended: { at: number; turn: number } | null
  /** Only task frames can change the names and start times in the file. */
  dirty?: boolean
  filed: string
  /** What the newest task is, for the card about a cut turn (rerun.ts). */
  kind: 'command' | 'helper'
  /** The tasks that are only a build or a check, and whether every task was one: of the turn, and of those that ran on into it. */
  builds: Set<string>
  onlyBuilds: boolean
}
const seen = new WeakMap<Rec, Seen>()

function seenOf(rec: Rec): Seen {
  let s = seen.get(rec)
  if (!s || s.gen !== rec.gen) {
    s = {
      gen: rec.gen,
      level: false,
      ids: new Map(),
      since: null,
      ended: null,
      filed: '',
      kind: 'command',
      builds: new Set(),
      onlyBuilds: true,
    }
    seen.set(rec, s)
  }
  return s
}

const UNNAMED = 'a background command'
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/** Does the background helper `id` run in this session's child now? A session that is ending, or has no child, runs none. */
export function helperRuns(rec: Rec | undefined, id: string): boolean {
  if (!rec?.q || rec.ending || (rec.state !== 'idle' && rec.state !== 'running')) return false
  const s = seen.get(rec)
  return !!s && s.gen === rec.gen && s.ids.has(id)
}

/** One frame of the child. True when it was the one that left no task running (the idle park may be armed again from now). */
export function noteBackgroundTasks(rec: Rec, m: SdkMessage, now = Date.now()): boolean {
  return rec.asks.noting(() => noteTaskFrame(rec, m, now)) // a helper that ended takes its cards with it
}

function noteTaskFrame(rec: Rec, m: SdkMessage, now: number): boolean {
  const sub = m.type === 'system' ? m.subtype : undefined
  if (sub !== 'background_tasks_changed' && !(typeof sub === 'string' && sub.startsWith('task_'))) return false
  const o = m as Record<string, unknown>
  const s = seenOf(rec)
  s.dirty = true
  const previous = s.ids
  const had = previous.size
  const record = (id: string, name: string) => {
    s.ids.set(id, { name, startedAt: previous.get(id)?.startedAt ?? now })
  }
  const [task, call] = [text(o.task_id), text(o.tool_use_id)]
  if (sub === 'task_started' && task && call && rec.turn?.builds?.includes(call)) s.builds.add(task)
  if (had === 0 && s.ended?.turn !== rec.lastTurnStart) s.onlyBuilds = true // one that ended in this turn still counts
  const noted = (type: unknown) => {
    s.kind = /agent|teammate|workflow/.test(String(type)) ? 'helper' : 'command'
  }
  if (sub === 'background_tasks_changed') {
    if (!Array.isArray(o.tasks)) return false
    s.level = true
    s.ids = new Map()
    for (const t of o.tasks as Array<Record<string, unknown> | null>) {
      const id = text(t?.task_id)
      if (!id || t?.ambient === true) continue
      record(id, text(t?.description) ?? UNNAMED)
      noted(t?.task_type)
    }
  } else if (!s.level) {
    const id = text(o.task_id)
    const patch = (o.patch ?? {}) as Record<string, unknown>
    if (
      id &&
      sub === 'task_started' &&
      o.is_backgrounded === true &&
      o.ambient !== true &&
      o.skip_transcript !== true
    ) {
      record(id, text(o.description) ?? UNNAMED)
      noted(o.task_type)
    } else if (id && sub === 'task_updated' && patch.is_backgrounded === true)
      record(id, text(patch.description) ?? s.ids.get(id)?.name ?? UNNAMED)
    else if (id && sub === 'task_notification') s.ids.delete(id)
    else if (id && sub === 'task_updated' && /^(completed|failed|killed)$/.test(String(patch.status))) s.ids.delete(id)
  }
  const last = had > 0 && s.ids.size === 0
  if ([...previous.keys()].some((id) => !s.ids.has(id) && !s.builds.has(id))) s.onlyBuilds = false
  if (s.ids.size > 0) s.ended = null
  else s.since = null // the hold is over
  if (last) s.ended = { at: now, turn: rec.lastTurnStart }
  return last
}

/** The child runs a background task now (the SDK's list is not empty). */
export function holdsBackground(rec: Rec): boolean {
  const s = seen.get(rec)
  return !!s && s.gen === rec.gen && s.ids.size > 0
}

/** What the turn that runs has in the background, or had until its last task ended in it: how far that got, its calls don't say. */
export function workOf(rec: Rec): 'command' | 'helper' | 'build' | undefined {
  const s = seen.get(rec)
  if (!s || s.gen !== rec.gen) return undefined
  if (s.ids.size === 0 && s.ended?.turn !== rec.lastTurnStart) return undefined
  return s.onlyBuilds && [...s.ids.keys()].every((id) => s.builds.has(id)) ? 'build' : s.kind
}

/**
 * The names of the background tasks the child runs now, short: kept in the file, for the update's look and for the next bridge
 * (lost-work.ts). None once the owner's park waits for the turn's end: that ends the work, and nothing may wake the thread for it.
 */
export function runningWork(rec: Rec): string[] {
  const s = seen.get(rec)
  if (!rec.q || s?.gen !== rec.gen || rec.parkAfterTurn === 'owner') return []
  return [...s.ids.values()].slice(0, 100).map(({ name }) => oneLine(name, 80) || UNNAMED)
}

/** Only running tasks count. When a newer one ends, the older one retains its original start. */
export function backgroundStartedAt(rec: Rec): number | undefined {
  const s = seen.get(rec)
  if (!s || s.gen !== rec.gen || !s.ids.size) return undefined
  let latest = 0
  for (const task of s.ids.values()) latest = Math.max(latest, task.startedAt)
  return latest
}

/** Did the names or start times change since this was last asked? */
export function workChanged(rec: Rec): boolean {
  const s = seenOf(rec)
  if (!s.dirty) return false
  s.dirty = false
  const now = s.ids.size ? JSON.stringify([...s.ids.values()]) : ''
  if (now === s.filed) return false
  s.filed = now
  return true
}

/**
 * The last task has just ended and no turn has begun since: the turn that reports what the tasks did is still to come. Counted from the
 * later of that end and the last activity, since a task that ended during a turn may be reported after it.
 */
export function reportDue(rec: Rec, now: number): boolean {
  const s = seen.get(rec)
  if (!s?.ended || s.gen !== rec.gen || s.ended.turn !== rec.lastTurnStart) return false
  return now - Math.max(s.ended.at, Date.parse(rec.entry.last_active_at ?? '') || 0) < REPORT_GRACE_MS
}

/** How long (ms) the idle park must still wait for this session's tasks; 0: none is running, or the ceiling has passed. */
function backgroundWaitMs(rec: Rec, now: number): number {
  const s = seen.get(rec)
  if (!s || s.gen !== rec.gen || s.ids.size === 0) return 0
  s.since ??= now // the first idle fire that finds a task begins the hold
  return Math.max(0, s.since + BACKGROUND_TASK_CEILING_MS - now)
}

/**
 * The idle park, `ms` from now. A session that is not idle any more, has a message owed or a cron job waiting is left alone; one whose
 * child still runs a background task waits on, up to the ceiling; any other is parked through `park`.
 */
export function armIdleTimer(rec: Rec, clock: Clock, ms: number, park: () => void): void {
  clearTimer(rec, clock, 'idleTimer')
  rec.idleTimer = clock.setTimeout(() => {
    rec.idleTimer = null
    if (rec.state !== 'idle' || rec.owed || rec.hasCrons || staysUp(rec)) return
    const wait = backgroundWaitMs(rec, clock.now())
    if (wait > 0) armIdleTimer(rec, clock, wait, park)
    else park()
  }, ms)
}
