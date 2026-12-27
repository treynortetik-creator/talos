// Pure Schedules logic (docs/SCHEDULES.md S5). No React and no schedule maths: Chronos computes every time and plain-words
// text, this file only groups, labels and compares what the snapshot already says.
import type { HealthIssueT, SchedulerHealthT, ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import {
  permissionWords as cardPermissionWords,
  dateOfRunKey,
  runsInSession,
  runsOnDate,
  safeLine,
  type WorkerStatusItemT,
} from '@talos-app/protocol'
import { dayForm } from '../../lib/format.ts'
import { COPY, FAILED_DOT_WINDOW_MS } from './constants.ts'
import { sameClock } from './zones.ts'

export * from './formLogic.ts'

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type Weekday = (typeof WEEKDAYS)[number]

/** A run key for a person: "2026-10-05" stays, a slot "2026-10-05T0945" reads "2026-10-05 09:45". */
export function runKeyLabel(ds: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})$/.exec(ds)
  return m ? `${m[1]} ${m[2]}:${m[3]}` : ds
}

/**
 * The time of one of today's runs, for a list of today's runs: when it started, else its slot's "09:45". A date-only key
 * ("2026-10-28") has no time: it says "today", where cutting the label to its last five characters gave "10-28", which read
 * as a clock time.
 */
export function runTimeToday(r: { ds: string; started_at?: string | null }, time: (iso: string) => string): string {
  if (r.started_at) return time(r.started_at)
  const slot = /T(\d{2})(\d{2})$/.exec(r.ds)
  return slot ? `${slot[1]}:${slot[2]}` : 'today'
}

export type Tone = 'ok' | 'danger' | 'accent' | 'warn' | 'muted'
export type RowStatus = { glyph: string; word: string; time: string | null; tone: Tone; running: boolean }

const SPACES = /[  ]/g

function fmt(opts: Intl.DateTimeFormatOptions, tz: string, ms: number): string {
  try {
    return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz }).format(ms).replace(SPACES, ' ')
  } catch {
    return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' }).format(ms).replace(SPACES, ' ')
  }
}

/** "7:31 AM" in `tz`. */
export function formatTime(iso: string, tz: string): string {
  return fmt({ hour: 'numeric', minute: '2-digit' }, tz, Date.parse(iso))
}

/** "YYYY-MM-DD" of an instant in `tz`. */
export function dayKey(ms: number, tz: string): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
  try {
    return p.format(ms)
  } catch {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(ms)
  }
}

const dayNumber = (key: string) => Math.round(Date.parse(`${key}T00:00:00Z`) / 86_400_000)

/** "today 7:30 AM", "tomorrow 7:30 AM", "Fri 5:00 PM", "Oct 9, 3:00 PM". */
export function whenLabel(iso: string, nowMs: number, tz: string): string {
  const t = formatTime(iso, tz)
  const diff = dayNumber(dayKey(Date.parse(iso), tz)) - dayNumber(dayKey(nowMs, tz))
  if (diff === 0) return `today ${t}`
  if (diff === 1) return `tomorrow ${t}`
  if (diff > 1 && diff < 7) return `${fmt({ weekday: 'short' }, tz, Date.parse(iso))} ${t}`
  return `${dateIn(Date.parse(iso), nowMs, tz)}, ${t}`
}

/** "Oct 9", or "Oct 9, 2025" when it is not this year (in `tz`). */
function dateIn(ms: number, nowMs: number, tz: string): string {
  const year = dayForm(ms, nowMs, tz) === 'year'
  return fmt({ month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}) }, tz, ms)
}

/**
 * A time that has passed (a run, the list's age) by the one rule (lib/format.ts dayForm) in the scheduler's zone: "9:00 AM"
 * today, "yesterday 7:31 AM", "Mon 7:31 AM", "Oct 21, 9:00 AM", "Oct 21, 2025, 9:00 AM". A bare clock time only ever means
 * today: last night's run no longer reads as a time still ahead.
 */
export function timeOnDay(iso: string, nowMs: number, tz: string): string {
  const ms = Date.parse(iso)
  const t = formatTime(iso, tz)
  switch (dayForm(ms, nowMs, tz)) {
    case 'today':
      return t
    case 'yesterday':
      return `yesterday ${t}`
    case 'weekday':
      return `${fmt({ weekday: 'short' }, tz, ms)} ${t}`
    default:
      return `${dateIn(ms, nowMs, tz)}, ${t}`
  }
}

/** A last run the row shows as "Failed": every finished status but ok and skipped (timed_out, launch_stalled, …). */
export const failedRun = (status: string) => status !== 'ok' && status !== 'running' && status !== 'skipped'

/** A run Talos ended itself, because the agent moved away or Talos was removed (chronos_runlog.py INTERRUPT_SUMMARY): no failure. */
const endedByTalos = (r: ScheduleT['last_run']) =>
  r?.status === 'session_ended' && /^Interrupted: /.test(r.summary ?? '')

/** "Tue Oct 6, 7:30 AM" in `tz`, with the zone only when the device's clock shows another time. */
export function dateTimeLabel(iso: string, tz: string, deviceTz: string | null | undefined): string {
  const ms = Date.parse(iso)
  const day = `${fmt({ weekday: 'short' }, tz, ms)} ${fmt({ month: 'short', day: 'numeric' }, tz, ms)}`
  return `${day}, ${formatTime(iso, tz)}${zoneSuffix(iso, tz, deviceTz)}`
}

/** The short name of a zone at an instant: "EDT", "GMT+5:30", "UTC". */
export function zoneShort(ms: number, tz: string): string {
  return fmt({ timeZoneName: 'short' }, tz, ms).split(' ').pop() ?? ''
}

/** A zone suffix (" EDT") only when the scheduler's clock and this device's show different times at that instant. */
export function zoneSuffix(iso: string, schedulerTz: string, deviceTz: string | null | undefined): string {
  const ms = Date.parse(iso)
  return sameClock(ms, schedulerTz, deviceTz) ? '' : ` ${zoneShort(ms, schedulerTz)}`
}

/** Offline, a row whose cached fire time has passed but whose catch-up window has not is waiting (a timestamp compare). */
export function waitingOffline(s: ScheduleT, nowMs: number, macOnline: boolean): boolean {
  if (macOnline || !s.next_run) return false
  if (s.paused || !s.enabled) return false
  if (!(s.today === 'not_due' || s.today === 'pending' || s.today === 'waiting')) return false
  const fire = Date.parse(s.next_run)
  return fire <= nowMs && nowMs < fire + s.catchup_min * 60_000
}

/** `short` is what a job row shows when `word` is a whole sentence; a screen reader still gets `word`. */
export type JobStatus = RowStatus & { short?: string }

export function rowStatus(
  s: ScheduleT,
  o: { nowMs: number; tz: string; macOnline: boolean; deviceTz?: string | null; agent: string },
): JobStatus {
  const when = (iso: string | undefined) =>
    iso ? `${timeOnDay(iso, o.nowMs, o.tz)}${zoneSuffix(iso, o.tz, o.deviceTz)}` : null
  const mk = (glyph: string, word: string, tone: Tone, time: string | null = null, running = false): RowStatus => ({
    glyph,
    word,
    time,
    tone,
    running,
  })
  if (s.today === 'held') return { ...mk('⏸', 'On hold: changed outside the app', 'warn'), short: 'On hold' }
  if (s.paused) return mk('⏸', 'Paused', 'muted')
  const ended = mk('–', 'Interrupted', 'muted', when(s.last_run?.started_at))
  const noAgent = { ...mk('⧗', `Waiting: ${o.agent} isn't running`, 'warn'), short: 'Waiting' }
  if (waitingOffline(s, o.nowMs, o.macOnline)) return noAgent
  switch (s.today) {
    case 'running':
      return { ...mk('', 'Running…', 'accent', null, true), short: 'Running' }
    case 'waiting':
      return s.wait_reason === 'no_session'
        ? noAgent
        : { ...mk('⧗', 'Waiting for the agent', 'warn'), short: 'Waiting' }
    case 'stalled':
      return { ...mk('✕', 'Background run stuck', 'danger'), short: 'Stuck' }
    case 'missed':
      return mk('!', 'Missed', 'warn')
    case 'failed':
      if (endedByTalos(s.last_run)) return ended
      return mk('✕', 'Failed', 'danger', when(s.last_run?.started_at))
    case 'ran':
      return mk('✓', 'Ran', 'ok', when(s.last_run?.started_at))
    default: {
      const r = s.last_run
      if (r && (r.status === 'ok' || r.status === 'running')) return mk('✓', 'Ran', 'ok', when(r.started_at))
      if (endedByTalos(r)) return ended
      if (r && failedRun(r.status)) return mk('✕', 'Failed', 'danger', when(r.started_at))
      return mk('○', 'Pending', 'muted')
    }
  }
}

/**
 * The status a job shows: `rowStatus`, except that a held job reads "On hold" on every day, never "Pending" or "Ran", because it
 * will not run. A failure or a live run still shows.
 */
export function jobStatus(
  s: ScheduleT,
  health: Pick<SchedulerHealthT, 'issues'> | null,
  o: Parameters<typeof rowStatus>[1],
): JobStatus {
  const own = rowStatus(s, o)
  return onHold(s, health) && !own.running && own.tone !== 'danger' ? rowStatus({ ...s, today: 'held' }, o) : own
}

/** The jobs that come with every agent (kit/jobs/jobs.json). */
const SHIPPED_JOBS: ReadonlySet<string> = new Set([
  'talos-morning-brief',
  'talos-weekly-wiki-lint',
  'talos-weekly-snapshot',
  'talos-memory-index',
  'talos-state-sweep',
  'talos-dream-cycle',
  'talos-watch-am',
  'talos-watch-mid',
  'talos-watch-pm',
  'talos-watch-eve',
])
/** A job that came with Talos, is off and never ran: nobody asked for it. One that was changed outside the app is not: it is shown. */
export const neverUsed = (s: ScheduleT): boolean =>
  SHIPPED_JOBS.has(s.id) &&
  !s.enabled &&
  !s.last_run &&
  !s.changed_outside &&
  s.today !== 'held' &&
  s.today !== 'running'

export type Groups = { today: ScheduleT[]; later: ScheduleT[]; off: ScheduleT[] }

export function isOff(s: ScheduleT, health: SchedulerHealthT): boolean {
  return !s.enabled || health.paused_all || s.kind === 'command' || s.when.type === 'events'
}

/**
 * A held job, on any day. The scheduler says `today: 'held'` only when the job is due that day; on other days only
 * `changed_outside` tells. A changed job is held whenever the scheduler requires approval, and `session_runner_conflict` is the
 * one state where it may not (the job then still runs), unless it names held jobs itself.
 */
export function onHold(
  s: Pick<ScheduleT, 'today' | 'changed_outside'>,
  health: Pick<SchedulerHealthT, 'issues'> | null = null,
): boolean {
  if (s.today === 'held') return true
  const has = (code: HealthIssueT['code']) => health?.issues.some((i) => i.code === code) ?? false
  return s.changed_outside && (has('held_jobs') || !has('session_runner_conflict'))
}

const byNext = (a: ScheduleT, b: ScheduleT) =>
  (a.next_run ? Date.parse(a.next_run) : Number.MAX_SAFE_INTEGER) -
    (b.next_run ? Date.parse(b.next_run) : Number.MAX_SAFE_INTEGER) || a.name.localeCompare(b.name)

export function groupSchedules(snap: ScheduleSnapshotT, nowMs: number): Groups {
  const tz = snap.health.tz
  const todayKey = dayKey(nowMs, tz)
  const g: Groups = { today: [], later: [], off: [] }
  for (const s of snap.schedules) {
    if (isOff(s, snap.health)) g.off.push(s)
    else if (
      s.today !== 'not_due' ||
      (s.last_run && dateOfRunKey(s.last_run.ds) === todayKey) ||
      (s.next_run && dayKey(Date.parse(s.next_run), tz) === todayKey)
    )
      g.today.push(s)
    else g.later.push(s)
  }
  g.today.sort(byNext)
  g.later.sort(byNext)
  g.off.sort((a, b) => a.name.localeCompare(b.name))
  return g
}

// ---- by thread (docs/OPTION-C.md "Thread schedules") ------------------------------------------------------------------

/** Who runs a thread's jobs: its own session (live, parked, or between), or the main session. */
export type Runner = 'own_live' | 'own_parked' | 'own' | 'main'

/** `{agent}` is the agent's own name (fill). */
export const RUNNER_WORDS: Record<Runner, string> = {
  own_live: 'own agent · live',
  own_parked: 'own agent · parked',
  own: 'own agent',
  main: 'run by {agent}',
}

/**
 * Who runs a thread's jobs right now. A thread with its own session runs them there, waking it when it is parked; when the Mac
 * cannot host sessions, or the session has failed or is stopping, main runs them (the router falls back to main the same way).
 */
export function runnerOf(o: {
  dedicated: boolean
  supported: boolean
  worker: Pick<WorkerStatusItemT, 'state'> | undefined
}): Runner {
  if (!o.dedicated || !o.supported) return 'main'
  const state = o.worker?.state
  if (state === 'failed' || state === 'stopping') return 'main'
  if (state === 'live' || state === 'busy') return 'own_live'
  // never started, parked, or parking: a job wakes it
  if (state === undefined || state === 'off' || state === 'parked') return 'own_parked'
  return 'own'
}

/** The group key of Main. A thread id starts with a letter (ThreadId), so no thread can ever have this key. */
export const MAIN_GROUP = '__main__'

/** What a background job's row says about who runs it. */
export const BACKGROUND_RUNNER = 'Runs in the background, no agent needed'

/**
 * Who runs ONE job, from the job's own runner first: only a session job (not a command) runs in a thread's own session. A job
 * that runs in the background, or in the session with a background backup, never reads as "own session".
 */
export function jobRunnerText(
  s: Pick<ScheduleT, 'runner' | 'kind' | 'permissions'>,
  group: Runner,
  threadName: string,
  /** The agent's own name. */
  agent: string,
): { text: string; own: boolean } {
  if (s.kind === 'command') return { text: 'Runs by itself on the Mac, no agent needed', own: false }
  // a restricted job is always headless, whatever its runner field says (runsInSession)
  if (s.runner === 'headless' || (s.runner === 'session' && !runsInSession(s)))
    return { text: BACKGROUND_RUNNER, own: false }
  if (s.runner === 'both') return { text: `Run by ${agent}, with a background backup`, own: false }
  return group === 'main'
    ? { text: `Run by ${agent}`, own: false }
    : { text: `Run by ${threadName}'s own agent`, own: true }
}

export type ThreadLite = { id: string; name: string; archived?: boolean | undefined }
export type ThreadGroup = {
  /** MAIN_GROUP, or the thread id. */
  key: string
  name: string
  runner: Runner
  rows: ScheduleT[]
}

/**
 * The jobs grouped by the thread they run in: Main first (no thread, the default thread, or a thread that is gone), then each
 * other thread in the order the app lists threads. Inside a group: today, then later, then off, as the list always ordered them.
 * A group with no jobs is left out.
 */
export function groupByThread(
  snap: ScheduleSnapshotT,
  nowMs: number,
  o: {
    threads: readonly ThreadLite[]
    agent: string
    defaultThread: string
    runner: (threadId: string | null) => Runner
  },
): ThreadGroup[] {
  const live = new Map(o.threads.filter((t) => !t.archived).map((t) => [t.id, t]))
  const keyOf = (s: ScheduleT) =>
    s.thread_id && s.thread_id !== o.defaultThread && live.has(s.thread_id) ? s.thread_id : MAIN_GROUP
  const by = new Map<string, ScheduleT[]>()
  for (const s of snap.schedules) by.set(keyOf(s), [...(by.get(keyOf(s)) ?? []), s])
  const order = [MAIN_GROUP, ...o.threads.map((t) => t.id).filter((id) => id !== o.defaultThread)]
  const out: ThreadGroup[] = []
  for (const key of order) {
    const rows = by.get(key)
    if (!rows?.length) continue
    const g = groupSchedules({ ...snap, schedules: rows }, nowMs)
    out.push({
      key,
      name: key === MAIN_GROUP ? o.agent : (live.get(key)?.name ?? key),
      runner: o.runner(key === MAIN_GROUP ? null : key),
      rows: [...g.today, ...g.later, ...g.off],
    })
  }
  return out
}

// ---- organized page (docs/SCHEDULES.md S5.2): groups with a header, the one next job, filter chips and search ----------------

/** The group of one-off jobs. Like MAIN_GROUP, a key no thread id can take (a ThreadId starts with a letter). */
export const ONEOFF_GROUP = '__oneoff__'

/** The group of Talos's own upkeep jobs, always the last one. */
export const UPKEEP_GROUP = '__upkeep__'
const UPKEEP_JOBS: ReadonlySet<string> = new Set([
  'talos-memory-index',
  'talos-weekly-snapshot',
  'talos-weekly-wiki-lint',
])
/** Talos's own housekeeping: a command that came with it and that nobody plans or edits here. */
export const isUpkeep = (s: Pick<ScheduleT, 'id' | 'kind'>): boolean => UPKEEP_JOBS.has(s.id) && s.kind === 'command'

export type JobFilter = 'failed' | 'paused' | 'oneoff'

/** A one-off job runs once, whatever thread it belongs to. */
export const isOneOff = (s: Pick<ScheduleT, 'when'>) => s.when.type === 'once'

/** A job whose last word is a failure: failed, stuck, or a last run that failed. (The same words the row's red status uses.) */
export function isFailedJob(s: ScheduleT, o: { nowMs: number; health: SchedulerHealthT }): boolean {
  if (isOff(s, o.health)) return false // an off job, or every job paused, shows no failure on its row
  return rowStatus(s, { nowMs: o.nowMs, tz: o.health.tz, macOnline: true, agent: '' }).tone === 'danger'
}

/** A job on hold, due today or not, waits for the owner to review it. */
export const needsOwner = onHold

/** The one job that runs next: the earliest run still to come among the jobs that are on. */
export function nextJob(rows: readonly ScheduleT[], health: SchedulerHealthT, nowMs: number): ScheduleT | null {
  let best: ScheduleT | null = null
  let bestAt = Number.POSITIVE_INFINITY
  for (const s of rows) {
    if (isOff(s, health) || s.paused || onHold(s, health) || !s.next_run) continue
    const at = Date.parse(s.next_run)
    if (at > nowMs && at < bestAt) {
      best = s
      bestAt = at
    }
  }
  return best
}

/** "in 12 min 05 s": seconds under an hour, then hours and minutes, then days and hours. */
export function countdownText(iso: string, nowMs: number): string {
  const s = Math.floor((Date.parse(iso) - nowMs) / 1000)
  if (s <= 0) return 'now'
  if (s < 60) return `in ${s} s`
  const pad = (n: number) => String(n).padStart(2, '0')
  if (s < 3600) return `in ${Math.floor(s / 60)} min ${pad(s % 60)} s`
  if (s < 86_400) return `in ${Math.floor(s / 3600)} h ${pad(Math.floor((s % 3600) / 60))} min`
  return `in ${Math.floor(s / 86_400)} d ${Math.floor((s % 86_400) / 3600)} h`
}

export type OrgGroup = {
  /** MAIN_GROUP, ONEOFF_GROUP, UPKEEP_GROUP, or the thread id. */
  key: string
  name: string
  /** Who runs the thread's jobs; null for the one-off group and Talos's upkeep (their jobs come from every thread). */
  runner: Runner | null
  rows: ScheduleT[]
  /** The groups with no runner: the thread group each job came from (who runs it, and its name), by job id. */
  from?: Record<string, { runner: Runner; name: string }>
  count: number
  /** The earliest run still to come in the group (ISO), or null when nothing in it is on. */
  next: string | null
  /** A job in the group failed: the red dot. */
  failed: boolean
  /** The group opens itself: a job failed or waits for the owner. */
  autoOpen: boolean
}

/**
 * The thread groups as the page shows them: one-off jobs lifted out into a group of their own, then Talos's own upkeep (last), then the filter chips
 * (a job stays if it fits ANY chosen chip) and the search (by name) applied, groups left with nothing dropped, and each header's
 * count, next run and flags worked out from the jobs that are left.
 */
export function organize(
  groups: readonly ThreadGroup[],
  o: { nowMs: number; health: SchedulerHealthT; filters: ReadonlySet<JobFilter>; query: string },
): OrgGroup[] {
  const q = o.query.trim().toLowerCase()
  const fo = { nowMs: o.nowMs, health: o.health }
  const keep = (s: ScheduleT, thread: string) =>
    (o.filters.size === 0 ||
      (o.filters.has('failed') && isFailedJob(s, fo)) ||
      (o.filters.has('paused') && (s.paused || !s.enabled)) ||
      (o.filters.has('oneoff') && isOneOff(s))) &&
    (q === '' ||
      s.name.toLowerCase().includes(q) ||
      thread.toLowerCase().includes(q) ||
      s.prompt_preview.toLowerCase().includes(q))
  const from: Record<string, { runner: Runner; name: string }> = {}
  const lifted = (which: (s: ScheduleT) => boolean) =>
    groups.flatMap((g) =>
      g.rows.filter(which).map((s) => {
        from[s.id] = { runner: g.runner, name: g.name }
        return s
      }),
    )
  const parts: Array<Pick<OrgGroup, 'key' | 'name' | 'runner' | 'from'> & { rows: ScheduleT[] }> = groups.map((g) => ({
    key: g.key,
    name: g.name,
    runner: g.runner,
    rows: g.rows.filter((s) => !isOneOff(s) && !isUpkeep(s)),
  }))
  parts.push({ key: ONEOFF_GROUP, name: COPY.oneOffGroup, runner: null, rows: lifted(isOneOff), from })
  parts.push({ key: UPKEEP_GROUP, name: COPY.upkeepGroup, runner: null, rows: lifted(isUpkeep), from })
  const out: OrgGroup[] = []
  for (const p of parts) {
    const rows = p.rows.filter((s) => keep(s, p.from?.[s.id]?.name ?? p.name))
    if (rows.length === 0) continue
    const failed = rows.some((s) => isFailedJob(s, fo))
    const upcoming = rows
      .filter((s) => !isOff(s, o.health) && !s.paused && !onHold(s, o.health) && s.next_run)
      .map((s) => s.next_run as string)
      .filter((iso) => Date.parse(iso) > o.nowMs)
      .sort((a, b) => Date.parse(a) - Date.parse(b))
    out.push({
      ...p,
      rows,
      count: rows.length,
      next: upcoming[0] ?? null,
      failed,
      // all jobs come back paused on a new Mac, Talos's own too: closed, nobody would find those to turn them on
      autoOpen:
        failed || rows.some((s) => needsOwner(s, o.health) || (p.key === UPKEEP_GROUP && s.enabled && s.paused)),
    })
  }
  return out
}

/** Words for the run kind: S5.3 "How it runs". */
export function runnerWords(runner: ScheduleT['runner']): string {
  if (runner === 'session') return 'With your live agent (a helper agent does the work)'
  if (runner === 'headless') return 'In the background, with no agent'
  return 'Your agent, with a background backup (set outside Talos)'
}
export function permissionWords(s: Pick<ScheduleT, 'permissions' | 'allowed_tools' | 'runner'>): string {
  if (s.permissions === 'full')
    return s.runner === 'headless' ? 'Full permissions, nobody watching' : 'As your live agent (its permissions)'
  if (s.permissions === 'command') return 'Runs a fixed task (view only here)'
  // the same words as the approval card (#1761): the page and the card never disagree about what a job can do
  return cardPermissionWords('restricted', s.allowed_tools, Number.POSITIVE_INFINITY)
}

// ---- health banner ----------------------------------------------------------------------------------------------

export type BannerButton = 'fix' | 'resume' | 'review' | 'show' | 'retry' | 'update' | 'turn_on'
export type Banner = {
  key: string
  code: HealthIssueT['code'] | 'no_session' | 'offline' | 'scheduler_behind'
  text: string
  fix: string[] | null
  /** A sentence before the numbered steps, when the scheduler wrote one. */
  fixIntro?: string | null
  button: BannerButton
  /** `headless_blocked` also offers Retry. */
  retry?: boolean
  /** `tick_missing` and `run_hung` offer Restart scheduler (#2039). */
  restart?: boolean
  /** `session_runner_conflict` offers Let Talos run my jobs (#1629). */
  takeOver?: boolean
  scheduleId?: string | null
  severity: HealthIssueT['severity']
}

/** Worst first. */
const ORDER: Array<HealthIssueT['code'] | 'no_session' | 'scheduler_behind'> = [
  'session_runner_conflict',
  'registry_unreadable',
  'paused_all',
  'tick_missing',
  'no_session',
  'tcc_suspected',
  'headless_blocked',
  'launch_stalled',
  'run_hung',
  'adapter_timeout',
  'held_jobs',
  'cannot_run_here',
  'scheduler_behind',
  'registry_synced_folder',
  'legacy_both_runner',
  'missed_recently',
]

/**
 * `issue.fix` as plain text: optional lead-in, then steps. Chronos numbers steps inline ("... 1. At the Mac, ... 2. Or ...")
 * as well as on separate lines; both split the same way.
 */
export function fixParts(fix: string | null): { intro: string | null; steps: string[] } {
  if (!fix) return { intro: null, steps: [] }
  const text = fix.trim()
  // step numbers count 1, 2, 3…: any other number before a ". " ("wait 10. Then…", "at 3. Retry") is text, not a step
  const all = [...text.matchAll(/(?:^|\s)(\d+)[.)]\s+/g)]
  const marks: RegExpMatchArray[] = []
  for (const m of all) if (Number(m[1]) === marks.length + 1) marks.push(m)
  if (marks.length >= 1) {
    const at = (m: RegExpMatchArray) => (m.index ?? 0) + (m[0].startsWith(m[1] as string) ? 0 : 1)
    const intro = text.slice(0, at(marks[0] as RegExpMatchArray)).trim()
    const steps = marks.map((m, i) => {
      const next = marks[i + 1]
      return text.slice((m.index ?? 0) + m[0].length, next ? at(next) : undefined).trim()
    })
    return { intro: intro || null, steps: steps.filter(Boolean) }
  }
  const lines = text
    .split(/\n+/)
    .map((l) => l.replace(/^\s*[-*]\s*/, '').trim())
    .filter(Boolean)
  return { intro: null, steps: lines.length ? lines : [text] }
}

const noSessionFix = (agent: string) => [
  `Open Claude Code on your Mac in your agent folder and start ${agent}.`,
  'Waiting jobs run as soon as it is back, as long as they are inside their catch-up window.',
]

/** Where the fix is the banner's own button, How to fix names that button (#2085). */
const BUTTON_FIX = {
  resume: ['Close this, then press Resume on the banner. Your jobs run on their own again.'],
  review: [
    'Close this, then press Review on the banner. It opens a job that is on hold, so you can review the change.',
  ],
  show: [
    "Close this, then press Show on the banner. Missed jobs don't run again on their own: use Run now on the job.",
  ],
}

/** The one banner the screen shows: the worst problem. While Chronos's own timers are on, a waiting job is not named. */
export function pickBanner(snap: ScheduleSnapshotT, agent: string): Banner | null {
  const conflict = snap.health.issues.some((i) => i.code === 'session_runner_conflict')
  return healthProblems(snap, agent).find((b) => !(conflict && b.code === 'no_session')) ?? null
}

/** What the owner agrees to when Talos takes the jobs over from Chronos's own timers (#1629). */
export function takeOverWords(unapproved: number): string {
  const held =
    unapproved === 0
      ? ''
      : ` ${unapproved === 1 ? '1 job you have not approved yet goes' : `${unapproved} jobs you have not approved yet go`} on hold: open each one in Schedules to review and approve it.`
  return `Talos runs your scheduled jobs from now on, instead of the scheduler's own timers.${held}`
}
/** The jobs that taking over puts on hold. */
export const unapprovedJobs = (snap: ScheduleSnapshotT | null): ScheduleT[] =>
  snap?.schedules.filter((j) => j.changed_outside && j.today !== 'held') ?? []

/** Codes the bridge also works out without the scheduler's own health answer: they do not show that it answered. */
const WITHOUT_HEALTH_ANSWER: ReadonlySet<HealthIssueT['code']> = new Set([
  'registry_unreadable',
  'session_runner_conflict',
  'paused_all',
  'tick_missing',
  'registry_synced_folder',
  'cannot_run_here',
  'truncated',
])
/** HealthIssue list cap: the bridge sorts by severity and cuts there. */
const MAX_ISSUES = 10
const SEVERITY = { error: 0, warn: 1, info: 2 } as const

/** Whether a problem this snapshot does not name is really gone, or the snapshot just can't say (#2085). */
function canSayGone({ health }: ScheduleSnapshotT, b: Banner): boolean {
  if (['not_installed', 'unsupported', 'off', 'error'].includes(health.state)) return false
  const { issues } = health
  if (issues.some((i) => i.code === 'adapter_timeout')) return false
  // `registry_unreadable` is a failed read, or one bad job in an otherwise full answer. A failed read with nothing to carry
  // forward has `headless: 'unknown'` and no issue that only the health answer can name. The `unreadable` rows do not tell:
  // they are empty when only a run can't be read, and are there too when the health answer failed.
  if (
    issues.some((i) => i.code === 'registry_unreadable') &&
    health.headless === 'unknown' &&
    issues.every((i) => WITHOUT_HEALTH_ANSWER.has(i.code))
  )
    return false
  // a full list may have been cut, and what was cut is no worse than its last entry
  const last = issues[MAX_ISSUES - 1]
  return !last || b.code === 'no_session' || SEVERITY[b.severity] < SEVERITY[last.severity]
}

/**
 * The problem `b` as this snapshot has it: its banner now, 'gone', or null when the snapshot can't say. The words are per
 * code, and a grouped problem changes its `schedule_id` as its count goes to or from one, so the same code is the same problem.
 */
export function problemNow(snap: ScheduleSnapshotT, b: Banner, agent: string): Banner | 'gone' | null {
  const all = healthProblems(snap, agent)
  return all.find((x) => x.key === b.key) ?? all.find((x) => x.code === b.code) ?? (canSayGone(snap, b) ? 'gone' : null)
}

/** Every problem that has How to fix words, worst first, whether or not the banner may show it. */
function healthProblems(snap: ScheduleSnapshotT, agent: string): Banner[] {
  const issues = snap.health.issues
  const waitingNoSession = snap.schedules.filter(
    (s) => s.today === 'waiting' && s.wait_reason === 'no_session' && !s.paused,
  )
  const cand: Banner[] = issues.map((i) => {
    const parts = fixParts(i.fix)
    const base = {
      key: `${i.code}:${i.schedule_id ?? ''}`,
      code: i.code,
      fix: parts.steps,
      fixIntro: parts.intro,
      severity: i.severity,
    }
    const text = safeLine(i.text)
    switch (i.code) {
      case 'paused_all':
        return { ...base, text, fix: BUTTON_FIX.resume, fixIntro: null, button: 'resume' as const }
      case 'held_jobs':
        return {
          ...base,
          text,
          fix: BUTTON_FIX.review,
          fixIntro: null,
          button: 'review' as const,
          scheduleId: i.schedule_id,
        }
      case 'missed_recently':
        return {
          ...base,
          text,
          fix: BUTTON_FIX.show,
          fixIntro: null,
          button: 'show' as const,
          scheduleId: i.schedule_id,
        }
      case 'headless_blocked':
      case 'tcc_suspected':
        // a real TCC stall reports both, and tcc_suspected's own steps end "Tap Retry background runs"
        return { ...base, text, button: 'fix' as const, retry: true }
      case 'session_runner_conflict':
        return {
          ...base,
          text,
          button: 'fix' as const,
          takeOver: true,
          ...(snap.health.headless === 'blocked' ? { retry: true } : {}),
        }
      case 'tick_missing':
      case 'run_hung':
        return {
          ...base,
          text,
          // no steps: the schedules are only off (after "Remove Talos from this Mac"), and one button turns them on
          button: i.code === 'tick_missing' && !i.fix ? ('turn_on' as const) : ('fix' as const),
          restart: true,
          ...(snap.health.headless === 'blocked' ? { retry: true } : {}),
        }
      case 'version_unsupported':
        // the scheduler that runs is behind this Talos: one button updates it, or the steps when the Mac says it can't
        // (with the state `unsupported` it is a Chronos too old to use, which has its own screen)
        return {
          ...base,
          ...(snap.health.state === 'unsupported' ? {} : { code: 'scheduler_behind' as const }),
          text,
          button: i.fix ? ('fix' as const) : ('update' as const),
        }
      default:
        return { ...base, text, button: 'fix' as const, ...(snap.health.headless === 'blocked' ? { retry: true } : {}) }
    }
  })
  if (waitingNoSession.length > 0)
    cand.push({
      key: 'no_session',
      code: 'no_session',
      text: `${agent} isn't running. ${waitingNoSession.length} ${waitingNoSession.length === 1 ? 'job is' : 'jobs are'} waiting.`,
      fix: noSessionFix(agent),
      button: 'fix',
      severity: 'warn',
    })
  const rank = (b: Banner) => {
    const i = ORDER.indexOf(b.code as never)
    return i === -1 ? ORDER.length : i
  }
  // not_installed / unsupported / off / truncated have their own screens or no banner
  const shown = cand.filter(
    (b) =>
      !['not_installed', 'version_unsupported', 'truncated'].includes(b.code) && !(b.code === 'registry_unreadable'),
  )
  shown.sort((a, b) => rank(a) - rank(b))
  return shown
}

// ---- screens other than the list ----------------------------------------------------------------------------------

export type EmptyKind =
  | 'update_app'
  | 'update_mac'
  | 'update_relay'
  | 'no_answer'
  | 'mac_offline'
  | 'old_chronos'
  | 'not_installed'
  | 'off'
  | 'unreadable'
  | 'no_jobs'
  | 'error'
  | null

export function emptyKind(snap: ScheduleSnapshotT | null, error: string | null): EmptyKind {
  if (error === 'update_app') return 'update_app'
  if (error === 'update_mac') return 'update_mac'
  if (error === 'update_relay') return 'update_relay'
  if (!snap) {
    if (error === 'no_answer') return 'no_answer'
    if (error === 'mac_offline') return 'mac_offline'
    return error ? 'error' : null
  }
  const h = snap.health
  // A scheduler that did not answer in time is not a missing one: the banner carrying the time-out says so.
  if (h.issues.some((i) => i.code === 'adapter_timeout') && snap.schedules.length === 0) return 'no_answer'
  if (h.state === 'not_installed') return 'not_installed'
  if (h.state === 'unsupported') return 'old_chronos'
  if (h.state === 'off') return 'off'
  if (snap.schedules.length === 0) {
    if (snap.unreadable.length > 0 || h.issues.some((i) => i.code === 'registry_unreadable')) return 'unreadable'
    return 'no_jobs'
  }
  return null
}

/** The dot on the tab (S5.1): stuck/error health, a job failed in the last 24 h, or a job waiting with no session. */
export function navDot(snap: ScheduleSnapshotT | null, nowMs: number): boolean {
  if (!snap) return false
  if (snap.health.state === 'stuck' || snap.health.state === 'error') return true
  return snap.schedules.some(
    (s) =>
      (s.today === 'waiting' && s.wait_reason === 'no_session') ||
      // every status the row shows as "Failed", not only `failed` (timed_out, launch_stalled, session_ended, …)
      (s.last_run != null &&
        !endedByTalos(s.last_run) &&
        failedRun(s.last_run.status) &&
        s.last_run.started_at !== undefined &&
        nowMs - Date.parse(s.last_run.started_at) < FAILED_DOT_WINDOW_MS) ||
      s.today === 'stalled',
  )
}

/** The problems whose text names jobs. `schedule.status` says them without the names; only the snapshot has those. */
const NAMES_JOBS: ReadonlySet<string> = new Set(['held_jobs', 'missed_recently', 'legacy_both_runner'])

/** The health a `schedule.status` brings, with the job names already shown kept. `ask`: it holds such a problem that is new here. */
export function healthFromStatus(
  next: SchedulerHealthT,
  shown: SchedulerHealthT,
): { health: SchedulerHealthT; ask: boolean } {
  let ask = false
  const issues = next.issues.map((i) => {
    if (!NAMES_JOBS.has(i.code)) return i
    const known = shown.issues.find((k) => k.code === i.code && k.schedule_id === i.schedule_id)
    if (!known) ask = true
    return known ? { ...i, text: known.text } : i
  })
  return { health: { ...next, issues }, ask }
}

/** A `schedule.status` that names a row whose `etag|state_rev` differs from the cache, or a removed row, needs a re-fetch. */
export function needsRefetch(
  frame: { changed: Array<{ id: string; etag: string; state_rev: string }>; removed: string[] },
  revs: Record<string, string>,
): boolean {
  if (frame.removed.some((id) => id in revs)) return true
  return frame.changed.some((c) => revs[c.id] !== `${c.etag}|${c.state_rev}`)
}

export const revsOf = (snap: ScheduleSnapshotT): Record<string, string> =>
  Object.fromEntries(snap.schedules.map((s) => [s.id, `${s.etag}|${s.state_rev}`]))

// ---- run now ------------------------------------------------------------------------------------------------------

/** The instant a wall clock `date` + `time` ("2026-10-05", "23:50") falls on in `tz`. */
function instantIn(date: string, time: string, tz: string): number {
  const wall = Date.parse(`${date}T${time}:00Z`)
  let at = wall
  // the zone's offset at the guess corrects the guess; the second pass settles a clock change between the two
  for (let i = 0; i < 2; i++) {
    const clock = fmt({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, tz, at)
    at += wall - Date.parse(`${dayKey(at, tz)}T${clock}:00Z`)
  }
  return at
}

const NEARER_RUN_MS = 12 * 3_600_000

/**
 * The date a Run now belongs to when that is yesterday's run and not today's: just after midnight, for a nightly job. The same rule as
 * Chronos's `last_night_key`: a plain recurring job, scheduled yesterday, whose fire today is more than 12 hours away (or it has none
 * today and yesterday's was under 12 hours ago). Else null.
 */
function lastNightDate(s: ScheduleT, nowMs: number, tz: string): string | null {
  const w = s.when
  if (w.type !== 'daily' && w.type !== 'weekdays' && w.type !== 'days' && w.type !== 'monthdays') return null
  const today = dayKey(nowMs, tz)
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  if (!runsOnDate(w, yesterday)) return null
  // today's run is spent already: Run now is about that one
  if (s.today === 'ran' || (s.last_run && dateOfRunKey(s.last_run.ds) === today)) return null
  const near = runsOnDate(w, today)
    ? instantIn(today, w.time, tz) - nowMs > NEARER_RUN_MS
    : nowMs - instantIn(yesterday, w.time, tz) < NEARER_RUN_MS
  return near ? yesterday : null
}

export type RunNowAsk = {
  lines: string[]
  again: boolean
  offerSession: boolean
  /** The sheet is only for a run that repeats one, replaces one, or runs with full permissions (or has a way round a blocked background run to offer): any other Run now is one tap. */
  needsSheet: boolean
}
export function runNowAsk(s: ScheduleT, h: SchedulerHealthT, nowMs: number, deviceTz?: string | null): RunNowAsk {
  const lines: string[] = []
  const tz = h.tz
  const clock = (iso: string) => `${formatTime(iso, tz)}${zoneSuffix(iso, tz, deviceTz)}`
  if (s.permissions === 'full') lines.push(`Run ${s.name} now? It runs with full permissions.`)
  else lines.push(`Run ${s.name} now?`)
  let again = false
  let replaces = false
  // `ds` is a run key: a date, or a slot (2026-10-05T0945) for a job with several fire times (HB1)
  const ranOn = (date: string) =>
    s.last_run !== null && dateOfRunKey(s.last_run.ds) === date && s.last_run.status === 'ok'
  const today = dayKey(nowMs, tz)
  const lastNight = lastNightDate(s, nowMs, tz)
  const ahead =
    s.next_run && Date.parse(s.next_run) > nowMs && dayKey(Date.parse(s.next_run), tz) === today
      ? clock(s.next_run)
      : null
  if (s.when.type === 'times') {
    // Run now on a job with several fire times is an extra run: it never takes one of its slots, so there is nothing to "run again"
    lines.push("This is an extra run. It doesn't use up any of its scheduled times.")
  } else if (s.when.type === 'once' && s.next_run && Date.parse(s.next_run) > nowMs) {
    // it has one run, on whatever day: this is it
    replaces = true
    const at = ahead ? `at ${ahead}` : `on ${dateTimeLabel(s.next_run, tz, deviceTz)}`
    lines.push(`Runs now instead of ${at}. It won't run again.`)
  } else if (lastNight) {
    // just after midnight it is yesterday's run, so today's still comes; a repeat only when that one was done
    again = ranOn(lastNight)
    if (again) {
      const started = s.last_run?.started_at
      const day = started && dayKey(Date.parse(started), tz) === today ? 'today' : 'yesterday'
      lines.push(`It already ran ${day}${started ? ` at ${clock(started)}` : ''}. Run again?`)
    }
    lines.push(`This counts as yesterday's run${ahead ? `; today's ${ahead} run still happens` : ''}.`)
  } else if (s.today === 'ran' || ranOn(today)) {
    again = true
    const at = s.last_run?.started_at ? clock(s.last_run.started_at) : 'earlier'
    lines.push(`It already ran today at ${at}. Run again?`)
  } else if (ahead) {
    replaces = true
    lines.push(`This counts as today's run; the ${ahead} run won't happen.`)
  }
  const offerSession =
    s.runner === 'headless' &&
    s.permissions !== 'restricted' &&
    (h.headless === 'blocked' || h.issues.some((i) => i.code === 'headless_blocked' || i.code === 'tcc_suspected'))
  return { lines, again, offerSession, needsSheet: again || replaces || s.permissions === 'full' || offerSession }
}
