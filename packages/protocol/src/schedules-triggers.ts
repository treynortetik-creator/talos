// The event triggers of a job, in the words of the card that approves them (#2395). Pure. A trigger is a way to start the job, and the
// event's text goes into the job's prompt. The job file is one that others can write, so every name, path and search here is UNTRUSTED:
// shown quoted, on one line, with hidden characters made visible (visibleMetaText, the rule for `meta`), and never followed.
import { type ScheduleWhenT, visibleMetaText } from './schedules.ts'

/** The triggers the card lists by name, the bytes all of them may take, and the bytes one name may take. What is left out is counted. */
const LINES_MAX = 20
const LIST_BYTES_MAX = 4096
const VALUE_BYTES_MAX = 600
const utf8 = (s: string) => new TextEncoder().encode(s).length

/** What the scheduler sent about a job's triggers: the triggers as it reads them (absent on an older Chronos) and how many the job has. */
export type JobTriggers = { list: readonly unknown[] | undefined; count: number }

/** A quoted, one-line form of an untrusted value; one that is too long says how much of it is missing. */
function quoted(v: string): string {
  const chars = [...v]
  let shown = ''
  let used = 0
  for (const [i, ch] of chars.entries()) {
    const piece = visibleMetaText(ch)
    used += utf8(piece)
    if (used > VALUE_BYTES_MAX) return `${JSON.stringify(shown)} (${chars.length - i} more characters not shown)`
    shown += piece
  }
  return JSON.stringify(shown)
}

const GITHUB_ITEM: Record<string, string> = { pr: 'pull request', issue: 'issue', release: 'release' }

/** One trigger: its line and its short kind. Null when it is not one this version can describe in full. */
function describe(t: unknown): { line: string; kind: string } | null {
  if (t === null || typeof t !== 'object') return null
  const { type, path, glob, query, body, repo, event } = t as Record<string, unknown>
  if (type === 'file' && typeof path === 'string' && typeof glob === 'string')
    return {
      line: `a new or changed file in ${quoted(path)}${glob === '*' ? '' : ` whose name matches ${quoted(glob)}`}`,
      kind: 'a file',
    }
  if (type === 'gmail' && typeof query === 'string' && typeof body === 'boolean')
    return {
      line: `a Gmail message matching ${quoted(query)}${body ? ' (the message body is included)' : ''}`,
      kind: 'a Gmail message',
    }
  if (type === 'github' && typeof repo === 'string' && typeof event === 'string' && Object.hasOwn(GITHUB_ITEM, event))
    return { line: `a new ${GITHUB_ITEM[event]} in ${quoted(repo)} on GitHub`, kind: 'GitHub activity' }
  if (type === 'webhook') return { line: 'a webhook call', kind: 'a webhook call' }
  return null
}

const total = (t: JobTriggers) => Math.max(t.count, t.list?.length ?? 0)

/** The lines that list a job's triggers, one each, ending with how many are not shown. Empty for a job with none. */
export function triggerLines(t: JobTriggers, runner: string, kind: string | undefined): string[] {
  const all = total(t)
  if (all === 0) return []
  const lines: string[] = []
  let used = 0
  for (const x of (t.list ?? []).slice(0, LINES_MAX)) {
    const line = `- ${describe(x)?.line ?? "a trigger that can't be shown here: read it in jobs.json at the Mac first"}`
    used += utf8(line) + 1
    if (used > LIST_BYTES_MAX) break
    lines.push(line)
  }
  const hidden = all - lines.length
  if (hidden > 0)
    lines.push(
      `- ${hidden} ${lines.length ? 'more ' : ''}trigger${hidden === 1 ? '' : 's'} not shown here: read ${hidden === 1 ? 'it' : 'them'} in jobs.json at the Mac first`,
    )
  const head =
    kind === 'command'
      ? "Event triggers (approved too; Chronos doesn't start a job that runs a command from an event):"
      : runner === 'session'
        ? "Event triggers (approved too; they can't start this job while it runs only in your live session. An event's text goes into the prompt):"
        : "Event triggers (each one can start this job, and the event's text goes into its prompt):"
  return [head, ...lines]
}

/** The card's "Runs" words: the clock schedule, and that events start the job too. Unchanged for a job with no triggers. */
export function runsWithTriggers(
  whenText: string,
  when: ScheduleWhenT | undefined,
  t: JobTriggers,
  runner: string,
  kind: string | undefined,
): string {
  const all = total(t)
  if (all === 0) return whenText
  const list = t.list ?? []
  const kinds = new Set(list.map((x) => describe(x)?.kind ?? 'other events'))
  if (all > list.length) kinds.add('other events')
  const names = [...kinds].join(', ')
  const tail =
    kind === 'command'
      ? `. Event triggers are set too (${names}), but can't start it: it runs a command`
      : runner === 'session'
        ? `. Event triggers are set too (${names}), but can't start it while it runs only in your live session`
        : when?.type === 'events'
          ? `: ${names}`
          : `. Events start it too: ${names}`
  return `${whenText}${tail}`
}
