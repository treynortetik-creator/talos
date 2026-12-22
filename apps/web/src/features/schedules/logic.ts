// Pure Schedules logic (docs/SCHEDULES.md S5). No React and no schedule maths: Chronos computes every time and plain-words
// text, this file only groups, labels and compares what the snapshot already says.
import type {
  HealthIssueT,
  ScheduleChangeT,
  ScheduleDraftT,
  SchedulerHealthT,
  ScheduleSnapshotT,
  ScheduleT,
} from '@talos-app/protocol'
import {
  permissionWords as cardPermissionWords,
  dateOfRunKey,
  runsInSession,
  safeLine,
  type WorkerStatusItemT,
} from '@talos-app/protocol'
import { dayForm } from '../../lib/format.ts'
import { COPY, FAILED_DOT_WINDOW_MS } from './constants.ts'
import { sameClock } from './zones.ts'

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
const failedRun = (status: string) => status !== 'ok' && status !== 'running' && status !== 'skipped'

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

export function rowStatus(
  s: ScheduleT,
  o: { nowMs: number; tz: string; macOnline: boolean; deviceTz?: string | null },
): RowStatus {
  const when = (iso: string | undefined) =>
    iso ? `${timeOnDay(iso, o.nowMs, o.tz)}${zoneSuffix(iso, o.tz, o.deviceTz)}` : null
  const mk = (glyph: string, word: string, tone: Tone, time: string | null = null, running = false): RowStatus => ({
    glyph,
    word,
    time,
    tone,
    running,
  })
  if (s.today === 'held') return mk('⏸', 'On hold: changed outside the app', 'warn')
  if (s.paused) return mk('⏸', 'Paused', 'muted')
  if (waitingOffline(s, o.nowMs, o.macOnline)) return mk('⧗', "Waiting: your agent isn't running", 'warn')
  switch (s.today) {
    case 'running':
      return mk('', 'Running…', 'accent', null, true)
    case 'waiting':
      return s.wait_reason === 'no_session'
        ? mk('⧗', "Waiting: your agent isn't running", 'warn')
        : mk('⧗', 'Waiting for the agent', 'warn')
    case 'stalled':
      return mk('✕', 'Background run stuck', 'danger')
    case 'missed':
      return mk('!', 'Missed', 'warn')
    case 'failed':
      return mk('✕', 'Failed', 'danger', when(s.last_run?.started_at))
    case 'ran':
      return mk('✓', 'Ran', 'ok', when(s.last_run?.started_at))
    default: {
      const r = s.last_run
      if (r && (r.status === 'ok' || r.status === 'running')) return mk('✓', 'Ran', 'ok', when(r.started_at))
      if (r && failedRun(r.status)) return mk('✕', 'Failed', 'danger', when(r.started_at))
      return mk('○', 'Pending', 'muted')
    }
  }
}

export type Groups = { today: ScheduleT[]; later: ScheduleT[]; off: ScheduleT[] }

export function isOff(s: ScheduleT, health: SchedulerHealthT): boolean {
  return !s.enabled || health.paused_all || s.kind === 'command' || s.when.type === 'events'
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

export const RUNNER_WORDS: Record<Runner, string> = {
  own_live: 'own agent · live',
  own_parked: 'own agent · parked',
  own: 'own agent',
  main: 'run by your main agent',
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

/**
 * Who runs ONE job, from the job's own runner first: only a session job (not a command) runs in a thread's own session. A job
 * that runs in the background, or in the session with a background backup, never reads as "own session".
 */
export function jobRunnerText(
  s: Pick<ScheduleT, 'runner' | 'kind' | 'permissions'>,
  group: Runner,
  threadName: string,
): { text: string; own: boolean } {
  if (s.kind === 'command') return { text: 'Runs as a command on the Mac', own: false }
  // a restricted job is always headless, whatever its runner field says (runsInSession)
  if (s.runner === 'headless' || (s.runner === 'session' && !runsInSession(s)))
    return { text: 'Runs in the background, no agent needed', own: false }
  if (s.runner === 'both') return { text: 'Run by your main agent, with a background backup', own: false }
  return group === 'main'
    ? { text: 'Run by your main agent', own: false }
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
  o: { threads: readonly ThreadLite[]; defaultThread: string; runner: (threadId: string | null) => Runner },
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
      name: key === MAIN_GROUP ? 'Main agent' : (live.get(key)?.name ?? key),
      runner: o.runner(key === MAIN_GROUP ? null : key),
      rows: [...g.today, ...g.later, ...g.off],
    })
  }
  return out
}

// ---- organized page (docs/SCHEDULES.md S5.2): groups with a header, the one next job, filter chips and search ----------------

/** The group of one-off jobs. Like MAIN_GROUP, a key no thread id can take (a ThreadId starts with a letter). */
export const ONEOFF_GROUP = '__oneoff__'

export type JobFilter = 'failed' | 'paused' | 'oneoff'

/** A one-off job runs once, whatever thread it belongs to. */
export const isOneOff = (s: Pick<ScheduleT, 'when'>) => s.when.type === 'once'

/** A job whose last word is a failure: failed, stuck, or a last run that failed. (The same words the row's red status uses.) */
export function isFailedJob(s: ScheduleT, o: { nowMs: number; health: SchedulerHealthT }): boolean {
  if (isOff(s, o.health)) return false // an off job, or every job paused, shows no failure on its row
  return rowStatus(s, { nowMs: o.nowMs, tz: o.health.tz, macOnline: true }).tone === 'danger'
}

/** A job on hold waits for the owner to review it. */
export const needsOwner = (s: Pick<ScheduleT, 'today'>) => s.today === 'held'

/** The one job that runs next: the earliest run still to come among the jobs that are on. */
export function nextJob(rows: readonly ScheduleT[], health: SchedulerHealthT, nowMs: number): ScheduleT | null {
  let best: ScheduleT | null = null
  let bestAt = Number.POSITIVE_INFINITY
  for (const s of rows) {
    if (isOff(s, health) || s.paused || s.today === 'held' || !s.next_run) continue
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
  /** MAIN_GROUP, ONEOFF_GROUP, or the thread id. */
  key: string
  name: string
  /** Who runs the thread's jobs; null for the one-off group (its jobs come from every thread). */
  runner: Runner | null
  rows: ScheduleT[]
  /** One-off group only: the thread group each job came from (who runs it, and its name), by job id. */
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
 * The thread groups as the page shows them: one-off jobs lifted out into a group of their own (last), then the filter chips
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
  const oneOffs = groups.flatMap((g) =>
    g.rows.filter(isOneOff).map((s) => {
      from[s.id] = { runner: g.runner, name: g.name }
      return s
    }),
  )
  const parts: Array<Pick<OrgGroup, 'key' | 'name' | 'runner' | 'from'> & { rows: ScheduleT[] }> = groups.map((g) => ({
    key: g.key,
    name: g.name,
    runner: g.runner,
    rows: g.rows.filter((s) => !isOneOff(s)),
  }))
  parts.push({ key: ONEOFF_GROUP, name: COPY.oneOffGroup, runner: null, rows: oneOffs, from })
  const out: OrgGroup[] = []
  for (const p of parts) {
    const rows = p.rows.filter((s) => keep(s, p.from?.[s.id]?.name ?? p.name))
    if (rows.length === 0) continue
    const failed = rows.some((s) => isFailedJob(s, fo))
    const upcoming = rows
      .filter((s) => !isOff(s, o.health) && !s.paused && s.today !== 'held' && s.next_run)
      .map((s) => s.next_run as string)
      .filter((iso) => Date.parse(iso) > o.nowMs)
      .sort((a, b) => Date.parse(a) - Date.parse(b))
    out.push({
      ...p,
      rows,
      count: rows.length,
      next: upcoming[0] ?? null,
      failed,
      autoOpen: failed || rows.some(needsOwner),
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
  if (s.permissions === 'command') return 'Runs a command (read-only here)'
  // the same words as the approval card (#1761): the page and the card never disagree about what a job can do
  return cardPermissionWords('restricted', s.allowed_tools, Number.POSITIVE_INFINITY)
}

// ---- health banner ----------------------------------------------------------------------------------------------

export type BannerButton = 'fix' | 'resume' | 'review' | 'show' | 'retry'
export type Banner = {
  key: string
  code: HealthIssueT['code'] | 'no_session' | 'offline'
  text: string
  fix: string[] | null
  /** A sentence before the numbered steps, when the scheduler wrote one. */
  fixIntro?: string | null
  button: BannerButton
  /** `headless_blocked` also offers Retry. */
  retry?: boolean
  /** `tick_missing` and `run_hung` offer Restart scheduler (#2039). */
  restart?: boolean
  scheduleId?: string | null
  severity: HealthIssueT['severity']
}

/** Worst first. */
const ORDER: Array<HealthIssueT['code'] | 'no_session'> = [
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
/** Just the steps (a lead-in counts as the first). */
export function fixSteps(fix: string | null): string[] {
  const p = fixParts(fix)
  return p.intro ? [p.intro, ...p.steps] : p.steps
}

const NO_SESSION_FIX = [
  'Open Claude Code on your Mac in your agent folder and start your agent.',
  'Waiting jobs run as soon as it is back, as long as they are inside their catch-up window.',
]

export function pickBanner(snap: ScheduleSnapshotT): Banner | null {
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
        return { ...base, text, fix: null, button: 'resume' as const }
      case 'held_jobs':
        return { ...base, text, fix: null, button: 'review' as const, scheduleId: i.schedule_id }
      case 'missed_recently':
        return { ...base, text, fix: null, button: 'show' as const, scheduleId: i.schedule_id }
      case 'headless_blocked':
      case 'tcc_suspected':
        // a real TCC stall reports both, and tcc_suspected's own steps end "Tap Retry background runs"
        return { ...base, text, button: 'fix' as const, retry: true }
      case 'tick_missing':
      case 'run_hung':
        return {
          ...base,
          text,
          button: 'fix' as const,
          restart: true,
          ...(snap.health.headless === 'blocked' ? { retry: true } : {}),
        }
      default:
        return { ...base, text, button: 'fix' as const, ...(snap.health.headless === 'blocked' ? { retry: true } : {}) }
    }
  })
  if (waitingNoSession.length > 0 && !issues.some((i) => i.code === 'session_runner_conflict'))
    cand.push({
      key: 'no_session',
      code: 'no_session',
      text: `Your agent isn't running. ${waitingNoSession.length} ${waitingNoSession.length === 1 ? 'job is' : 'jobs are'} waiting.`,
      fix: NO_SESSION_FIX,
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
  return shown[0] ?? null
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
        failedRun(s.last_run.status) &&
        s.last_run.started_at !== undefined &&
        nowMs - Date.parse(s.last_run.started_at) < FAILED_DOT_WINDOW_MS) ||
      s.today === 'stalled',
  )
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
  const ranToday =
    s.today === 'ran' ||
    (s.last_run !== null && dateOfRunKey(s.last_run.ds) === dayKey(nowMs, tz) && s.last_run.status === 'ok')
  if (s.when.type === 'times') {
    // Run now on a job with several fire times is an extra run: it never takes one of its slots, so there is nothing to "run again"
    lines.push("This is an extra run. It doesn't use up any of its scheduled times.")
  } else if (ranToday) {
    again = true
    const at = s.last_run?.started_at ? clock(s.last_run.started_at) : 'earlier'
    lines.push(`It already ran today at ${at}. Run again?`)
  } else if (s.next_run && Date.parse(s.next_run) > nowMs && dayKey(Date.parse(s.next_run), tz) === dayKey(nowMs, tz)) {
    replaces = true
    lines.push(`This counts as today's run; the ${clock(s.next_run)} run won't happen.`)
  }
  const offerSession =
    s.runner === 'headless' &&
    s.permissions !== 'restricted' &&
    (h.headless === 'blocked' || h.issues.some((i) => i.code === 'headless_blocked' || i.code === 'tcc_suspected'))
  return { lines, again, offerSession, needsSheet: again || replaces || s.permissions === 'full' || offerSession }
}

// ---- the form -----------------------------------------------------------------------------------------------------

export type WhenKind = 'daily' | 'weekdays' | 'days' | 'monthdays' | 'once'
export type FormState = {
  name: string
  kind: WhenKind
  time: string
  days: Weekday[]
  monthdays: string
  onceDate: string
  prompt: string
  threadId: string | null
  runner: 'session' | 'headless'
  permissions: 'full' | 'restricted'
  allowedTools: string
  notify: 'failure' | 'always' | 'never'
  catchup: string
  model: string
  description: string
  /** Job memory: the last results and a notepad are shown to each run. Off by default. */
  memory: boolean
}

export function whenFromForm(f: FormState): ScheduleDraftT['when'] | null {
  switch (f.kind) {
    case 'daily':
      return { type: 'daily', time: f.time }
    case 'weekdays':
      return { type: 'weekdays', time: f.time }
    case 'days':
      return f.days.length ? { type: 'days', days: f.days, time: f.time } : null
    case 'monthdays': {
      const days = f.monthdays
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number)
      if (!days.length || days.some((n) => !Number.isInteger(n) || n < 1 || n > 31)) return null
      return { type: 'monthdays', days: [...new Set(days)].sort((a, b) => a - b), time: f.time }
    }
    case 'once':
      return f.onceDate ? { type: 'once', at: `${f.onceDate}T${f.time}` } : null
  }
}

export function formFromSchedule(s: ScheduleT, prompt: string): FormState {
  const w = s.when
  const kind: WhenKind = w.type === 'events' || w.type === 'times' ? 'daily' : w.type
  return {
    name: s.name,
    kind,
    time: w.type === 'once' ? w.at.slice(11, 16) : 'time' in w ? w.time : '09:00',
    days: w.type === 'days' ? w.days : [],
    monthdays: w.type === 'monthdays' ? w.days.join(', ') : '',
    onceDate: w.type === 'once' ? w.at.slice(0, 10) : '',
    prompt,
    threadId: s.thread_id,
    runner: s.runner === 'headless' ? 'headless' : 'session',
    permissions: s.permissions === 'restricted' ? 'restricted' : 'full',
    allowedTools: s.allowed_tools.join('\n'),
    notify: s.notify,
    catchup: String(s.catchup_min),
    model: s.model ?? '',
    description: s.description,
    memory: s.memory === true,
  }
}

export const blankForm = (threadId: string | null): FormState => ({
  name: '',
  kind: 'daily',
  time: '09:00',
  days: [],
  monthdays: '',
  onceDate: '',
  prompt: '',
  threadId,
  runner: 'session',
  permissions: 'full',
  allowedTools: '',
  notify: 'failure',
  catchup: '180',
  model: '',
  description: '',
  memory: false,
})

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const toolsOf = (t: string) =>
  t
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)

/** True once the owner has changed any part of the schedule itself. */
export const whenTouched = (before: FormState, after: FormState): boolean =>
  after.kind !== before.kind ||
  after.time !== before.time ||
  !same(after.days, before.days) ||
  after.monthdays !== before.monthdays ||
  after.onceDate !== before.onceDate

/** The `set` of an update: ONLY what differs from the form the owner opened (S5.4). Nothing from the cached detail is resent. */
export function touchedSet(before: FormState, after: FormState): Extract<ScheduleChangeT, { op: 'update' }>['set'] {
  const set: Record<string, unknown> = {}
  if (after.name !== before.name) set.name = after.name.trim()
  if (after.description !== before.description) set.description = after.description
  if (after.prompt !== before.prompt) set.prompt = after.prompt
  if (whenTouched(before, after)) {
    const w = whenFromForm(after)
    if (w) set.when = w
  }
  if (after.threadId !== before.threadId) set.thread_id = after.threadId
  if (after.runner !== before.runner) set.runner = after.runner
  if (after.permissions !== before.permissions) set.permissions = after.permissions
  if (after.allowedTools !== before.allowedTools) set.allowed_tools = toolsOf(after.allowedTools)
  if (after.notify !== before.notify) set.notify = after.notify
  if (after.catchup !== before.catchup) set.catchup_min = Number(after.catchup)
  if (after.model !== before.model) set.model = after.model.trim() === '' ? null : after.model.trim()
  if (after.memory !== before.memory) set.memory = after.memory
  return set as never
}

export function slug(name: string, taken: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 34) || 'job'
  let id = base.length >= 2 ? base : `${base}-job`
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`.slice(0, 40)
  return id
}

export function draftFromForm(f: FormState, id: string): ScheduleDraftT | null {
  const when = whenFromForm(f)
  if (!when) return null
  return {
    id,
    name: f.name.trim(),
    description: f.description,
    when,
    catchup_min: Number(f.catchup),
    enabled: true,
    runner: f.runner,
    permissions: f.permissions,
    allowed_tools: f.permissions === 'restricted' ? toolsOf(f.allowedTools) : [],
    model: f.model.trim() === '' ? null : f.model.trim(),
    notify: f.notify,
    thread_id: f.threadId,
    prompt: f.prompt,
    ...(f.memory ? { memory: true } : {}),
  }
}

export const utf8Len = (s: string) => new TextEncoder().encode(s).length

/** Which field a `schedule_invalid` path belongs to ("draft.name", "set.prompt", "when.time"). */
export function fieldOfPath(path: string): string {
  const parts = path.split('.').filter((p) => p !== 'draft' && p !== 'set' && p !== 'change')
  const head = parts[0] ?? path
  // the form's own names for two fields whose protocol names differ
  return head === 'allowed_tools' ? 'tools' : head === 'catchup_min' ? 'catchup' : head
}
