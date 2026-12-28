// What the thread Overview page shows, worked out from data the app already has (no new protocol): the summary line, the
// merged activity list and the runs line. Plain functions of their inputs, so each is tested without a screen.
import { isSpokenFollowUp, type MessageT, type ScheduleSnapshotT, type ScheduleT } from '@talos-app/protocol'
import { relativeTime } from '../../../lib/format.ts'
import { markdownLines } from '../../../lib/markdownWords.ts'

/** "5 min ago", "now": relativeTime says "5 min", the page says it as a past time. */
export function ago(iso: string | null | undefined, nowMs: number): string {
  const r = relativeTime(iso, nowMs)
  return r === '' || r === 'now' ? r : `${r} ago`
}

const MODE_WORDS: Record<string, string> = {
  default: 'Ask before changes',
  acceptEdits: 'Auto-accept edits',
  plan: 'Plan mode',
  bypassPermissions: 'No approval asks',
  auto: 'Auto mode',
}

/** The running session's permission mode in words; an unknown value is shown as it came, none is none. */
export function approvalWords(mode: string | undefined): string | undefined {
  if (!mode) return undefined
  return Object.hasOwn(MODE_WORDS, mode) ? MODE_WORDS[mode] : mode
}

/** The same for a thread: a project under a Main on Auto works in its own folder without asking, though its session's own mode asks. */
export const threadApprovalWords = (mode: string | undefined, main: string | undefined, project: boolean) =>
  project && mode === 'default' && main === 'auto'
    ? 'Works in its own folder, asks before other changes'
    : approvalWords(mode)

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** This thread's jobs: a job with no thread belongs to the default thread. */
export function threadJobs(
  snap: ScheduleSnapshotT | null | undefined,
  threadId: string,
  defaultThread: string,
): ScheduleT[] {
  return snap?.schedules.filter((s) => (s.thread_id ?? defaultThread) === threadId) ?? []
}

export function schedulesCount(n: number): string {
  return plural(n, 'schedule', 'schedules')
}

export const firstLine = (text: string): string => text.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''

export type ActivityItem = { key: string; at: string; who: 'agent' | 'owner' | 'job'; text: string }

const RUN_WORDS: Record<string, string> = {
  running: 'running',
  ok: 'done',
  failed: 'failed',
  timed_out: 'timed out',
  launch_stalled: 'did not start',
  session_ended: 'session ended',
  skipped: 'skipped',
}

function messageLine(m: MessageT): string {
  const raw = m.text ?? ''
  const text = (m.format === 'markdown' && markdownLines(raw)[0]) || firstLine(raw)
  if (text) return text
  if (m.kind === 'voice_note' || m.kind === 'voice_turn') return firstLine(m.transcript?.text ?? '') || 'Voice note'
  if (m.kind === 'file') return 'Sent a file'
  if (m.kind === 'card') return 'Asked for your approval'
  return ''
}

/**
 * The thread's last messages (owner and agent, one line each) and its jobs' last runs, newest first. A run with no time
 * is left out (an old marker with no start): a list ordered by time cannot place it.
 */
export function recentActivity(
  messages: readonly MessageT[],
  jobs: readonly ScheduleT[],
  limit: number,
  messageLimit = limit,
): ActivityItem[] {
  const items: ActivityItem[] = []
  // walk back past system and empty rows until enough owner and agent lines are found
  let taken = 0
  for (let i = messages.length - 1; i >= 0 && taken < messageLimit; i--) {
    const m = messages[i] as MessageT
    if ((m.author !== 'owner' && m.author !== 'agent') || isSpokenFollowUp(m)) continue
    const text = messageLine(m)
    if (!text) continue
    items.push({ key: `m-${m.id}`, at: m.created_at, who: m.author, text })
    taken++
  }
  for (const s of jobs) {
    const r = s.last_run
    const at = r?.started_at ?? r?.ended_at
    if (!r || !at) continue
    items.push({
      key: `j-${s.id}-${r.run_id ?? r.ds}`,
      at,
      who: 'job',
      text: `${s.name}: ${RUN_WORDS[r.status] ?? r.status}`,
    })
  }
  return items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, limit)
}

const BAD_RUN = new Set(['failed', 'timed_out', 'launch_stalled'])

/** "2 scheduled jobs, last run ok": null when the thread has no job. */
export function runsLine(jobs: readonly ScheduleT[]): string | null {
  if (jobs.length === 0) return null
  const ran = jobs.flatMap((s) => (s.last_run ? [s.last_run] : []))
  const head = plural(jobs.length, 'scheduled job', 'scheduled jobs')
  if (ran.length === 0) return `${head}, not run yet`
  const newest = ran.reduce((a, b) => (Date.parse(b.started_at ?? '') > Date.parse(a.started_at ?? '') ? b : a))
  return `${head}, last run ${BAD_RUN.has(newest.status) ? 'failed' : 'ok'}`
}
