// The time of a one-time job the agent proposes. The scheduler takes a local date and time and reads it in its own zone (the
// Mac's), while the agent is told the owner's time in the zone of Settings (`local_time`, clock-meta.ts). After a trip the two
// can differ, so the agent may give the time with an offset; it is turned into the scheduler's local time here.
import type { ScheduleChangeT, ScheduleT } from '@talos-app/protocol'
import { localTime, noteZone } from '../clock-meta.ts'
import { afterRepeat, askedInstant, instantsOf, wallOf } from '../wake-me/time.ts'
import { shortWhen } from './format.ts'

type When = Extract<ScheduleChangeT, { op: 'create' }>['draft']['when']

const NOTHING = 'Nothing was proposed.'
const HAS_OFFSET = /(Z|[+-]\d{2}:\d{2})$/

/** "2026-10-05T14:00-04:00": the clock of `zone` at `ms`, to the minute. */
function clockOf(ms: number, zone: string): string {
  return (localTime(new Date(ms).toISOString(), zone) ?? new Date(ms).toISOString()).replace(/:\d{2}(?=[+-])/, '')
}

/**
 * `at`, a time with no offset, as `zone` reads it, with the offset that zone has on THAT date (today's can be an hour off). Both
 * passes of a repeated hour are given; a time that has passed is marked, since it would be refused.
 */
function reading(at: string, zone: string, now: number): string {
  const asked = askedInstant({ at }, now, zone)
  if (!asked.ok) return 'a time that does not happen (the clocks skip it)'
  return instantsOf(wallOf(asked.ms, zone), zone)
    .map((ms) => `${clockOf(ms, zone)}${ms <= now ? ' (already passed)' : ''}`)
    .join(' or ')
}

export type Clocks = {
  now: number
  /** The zone the scheduler reads local times in. */
  zone: string
  /** `timezone` in Settings, the zone of the `local_time` the agent is told. */
  settingsZone: string | undefined
}

/**
 * `when` with a one-time `at` as the scheduler wants it, or why it is refused. Anything that is not a one-time job with a text
 * `at` is handed back as it is: the schema judges it. A time without an offset is refused when Settings and the scheduler would
 * read it as different instants, because nobody can tell which was meant.
 */
export function resolveWhen(when: unknown, c: Clocks): { ok: true; when: unknown } | { ok: false; error: string } {
  if (typeof when !== 'object' || when === null) return { ok: true, when }
  const w = when as Record<string, unknown>
  if (w.type !== 'once' || typeof w.at !== 'string') return { ok: true, when }
  const at = w.at.trim()
  const asked = askedInstant({ at }, c.now, c.zone)
  const told = noteZone(c.settingsZone)
  const first = (zone: string) => instantsOf(at.slice(0, 16), zone)[0]
  // before the scheduler's own verdict: a time only its zone skips is a real one on the other clock
  const real = asked.ok || askedInstant({ at }, c.now, told).ok
  if (!HAS_OFFSET.test(at) && real && first(told) !== first(c.zone))
    return {
      ok: false,
      error: `when.at has no offset, and it is another moment on each of two clocks. On the clock of \`local_time\`, the Settings time zone ${told} (now ${clockOf(c.now, told)}), it is ${reading(at, told, c.now)}. On the scheduler's clock, ${c.zone} (now ${clockOf(c.now, c.zone)}), it is ${reading(at, c.zone, c.now)}. ${NOTHING} Propose it again with the one you mean, offset included. For a wait of minutes or hours, add it to \`local_time\` and keep that offset. If the owner named a time of day and you can't tell which clock they meant, ask them.`,
    }
  if (!asked.ok) return { ok: false, error: `when.at: ${asked.error} ${NOTHING}` }
  if (asked.ms <= c.now)
    return {
      ok: false,
      error: `when.at: ${clockOf(asked.ms, c.zone)} has already passed. It is now ${clockOf(c.now, c.zone)} for the scheduler (${c.zone}). ${NOTHING} Give a later time.`,
    }
  const later = afterRepeat(asked.ms, c.zone)
  if (later !== undefined)
    return {
      ok: false,
      error: `when.at: the clocks go back in ${c.zone}, and that is the second time it is ${wallOf(asked.ms, c.zone).slice(11)}; the scheduler can only run at the first. ${NOTHING} Give ${clockOf(later, c.zone)} or later, or an earlier time.`,
    }
  return { ok: true, when: { ...w, at: wallOf(asked.ms, c.zone) } }
}

/** Did the agent give the one-time `at` with an offset? Then it named a moment, and the job stays at it when the Mac changes zone. */
export const namesMoment = (when: unknown): boolean => {
  const w = when as { type?: unknown; at?: unknown } | null | undefined
  return w?.type === 'once' && typeof w.at === 'string' && HAS_OFFSET.test(w.at.trim())
}

/** What the agent is told with its card: which zone the job's times are in, what the time is there now, and if the job is off. */
export function whenNote(when: When, now: number, zone: string, on: boolean): string {
  const clock = `the scheduler's zone is ${zone}, where it is now ${clockOf(now, zone)}`
  const off = on ? '' : ' The job is off: it will not run until a change with `enabled: true` is approved.'
  if (when.type !== 'once') return `Its times are local times on the scheduler's clock: ${clock}.${off}`
  const at = clockOf(firesAt(when.at, zone), zone)
  return `${on ? 'It runs once, at' : 'Its one time is'} ${at}: ${clock}.${off}`
}

/** The new `when` a change carries, if it has one. */
export function whenOf(change: ScheduleChangeT): When | undefined {
  if (change.op === 'create') return change.draft.when
  return change.op === 'update' ? change.set.when : undefined
}

/** The instant the scheduler starts a one-time job set for `local`: a time the clocks skip is the first minute after the gap. */
function firesAt(local: string, zone: string): number {
  const wall = Date.parse(`${local}:00Z`)
  for (let min = 0; min <= 24 * 60; min++) {
    const found = instantsOf(new Date(wall + min * 60_000).toISOString().slice(0, 16), zone)[0]
    if (found !== undefined) return found
  }
  return wall
}

/** The one-time run a change asks for: it gives the job a time, or turns the job back on with the time it has. */
type OnceRun = {
  at: string
  /** False when the job is off after the change, so nothing is due to run. */
  on: boolean
  /** The change only turns the job on: the time is the job's old one. */
  reused: boolean
  catchupMin: number
}
/** `job` is the job as it is now; undefined for a create, or when it could not be read (then a new time counts as an on job's). */
export function onceRunOf(change: ScheduleChangeT, job: ScheduleT | undefined): OnceRun | undefined {
  if (change.op === 'create') {
    const { when, enabled, catchup_min } = change.draft
    return when.type === 'once' ? { at: when.at, on: enabled, reused: false, catchupMin: catchup_min } : undefined
  }
  if (change.op !== 'update') return undefined
  const reused = !change.set.when
  if (reused && !(change.set.enabled === true && job?.enabled === false)) return undefined
  const when = change.set.when ?? job?.when
  if (when?.type !== 'once') return undefined
  return {
    at: when.at,
    on: change.set.enabled ?? job?.enabled ?? true,
    reused,
    catchupMin: change.set.catchup_min ?? job?.catchup_min ?? 180,
  }
}

/**
 * Why the agent may not propose a one-time run the scheduler would never start: the job is turned back on with a time that has
 * passed, or the scheduler has no run ahead for it (`nextRuns`; it runs a one-time job once per date, so not again on that date).
 */
export function neverRuns(run: OnceRun | undefined, nextRuns: string[], now: number, zone: string): string | undefined {
  if (!run?.on) return undefined
  const ms = firesAt(run.at, zone)
  if (run.reused && ms <= now)
    return `This one-time job was for ${clockOf(ms, zone)}, which has already passed. ${NOTHING} Give a new \`when\` in the same change.`
  if (nextRuns.length === 0)
    return `The scheduler would not run this job at ${clockOf(ms, zone)}: a one-time job runs once per date, and this one is already done for that date. ${NOTHING} Create a new job for it instead.`
  return undefined
}

/** Whether a one-time run drawn on a card in zone `drawn` would now start at another moment, read in zone `now`. */
export function onceMoved(run: OnceRun | undefined, drawn: string, now: string): boolean {
  return run !== undefined && drawn !== now && firesAt(run.at, drawn) !== firesAt(run.at, now)
}

/** Whether the scheduler would no longer start this one-time run: its time and its catch-up window are over. */
export function onceTooLate(run: OnceRun | undefined, now: number, zone: string): boolean {
  return Boolean(run?.on) && now >= firesAt((run as OnceRun).at, zone) + (run as OnceRun).catchupMin * 60_000
}

/** What a saved one-time job does when its time has just passed (the scheduler still starts it, late). '' when that is not so. `at` is read in `atZone`, and all is said on the clock of `zone`. */
export function lateStart(
  run: OnceRun | undefined,
  saved: ScheduleT,
  pausedAll: boolean,
  zone: string,
  atZone = zone,
): string {
  if (!run?.on || (saved.today !== 'waiting' && saved.today !== 'running')) return ''
  const passed = ` Its time, ${shortWhen(new Date(firesAt(run.at, atZone)).toISOString(), zone)}, has passed`
  if (!saved.paused && !pausedAll) return `${passed}, so it runs now.`
  const until = saved.window_ends ? ` before ${shortWhen(saved.window_ends, zone)}` : ''
  return `${passed} and it is paused: it runs only if you resume it${until}.`
}
