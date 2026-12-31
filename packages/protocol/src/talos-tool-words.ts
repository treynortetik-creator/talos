// Plain words for a permission card about one of Talos's own tools (`mcp__talos-app__<tool>`). The card's bound title and body stay
// as the protocol composes them (an app that checks them must keep matching); this only changes what the owner reads, and only when the
// words show the WHOLE call: a name outside the closed list, an input that is not a plain object, a part that would be cut or dropped,
// or anything the raw card marks as hidden returns undefined and the raw card stays. Every shown part goes through
// permissionVisibleText, so a line break or an odd space is marked as it is on the raw preview. Pure.
import {
  AGENT_SETTING_PATHS,
  type CardT,
  describeValue,
  hasDuplicateJsonKey,
  labelOfPath,
  type PermissionRequestT,
  permissionHiddenReasons,
  permissionRequestOf,
  permissionVisibleText,
  STEP_JOB_MAX_STEPS,
  TALOS_TOOL_PREFIX,
} from './index.ts'

const TITLE_VALUE_MAX = 60
const LINE_MAX = 200
const HANDOFF_LINE_MAX = 1300 // a hand-off's text may have 1200 characters (bridge worker/handoff.ts)
const FIELDS_MAX = 8

/** A short plain title for each tool the bridge registers (a tool not listed here keeps its raw card). */
const TITLES: Record<string, string> = {
  app_result: 'Report what an app did',
  app_show: 'Show an app',
  archive_thread: 'Archive a thread',
  attach: 'Attach a file to a reply',
  browser_import_logins: 'Import logins from your browser',
  card: 'Show you a card',
  card_result: 'Report what a card did',
  config_propose: 'Change a Talos setting',
  create_thread: 'Create a thread',
  fleet_send: 'Send a message to another agent',
  fleet_status: 'Read the status of your agents',
  handoff: 'Hand a task to another agent',
  inbox_raw: 'Read an inbox message',
  inbox_triage: 'Sort your inbox',
  job_steps: 'Note how far a job is',
  library_pinned: 'List the documents you pinned',
  list_apps: 'List your apps',
  list_threads: 'List your threads',
  memory_lookup: 'Look something up in memory',
  memory_note_read: 'Read a memory note',
  no_answer: 'Mark a message as needing no answer',
  request_secret: 'Ask you for a password or key',
  peer_send: 'Send a message to a linked agent',
  permission_mode: 'Change the permission mode',
  publish_page: 'Publish a page',
  widget_delete: 'Delete a list it made for you',
  widget_list: 'Look at the lists it made for you',
  widget_save: 'Make or change a list for you',
  read_inbound: 'Read new messages',
  read_thread: 'Read a thread',
  reply: 'Reply in a thread',
  restart_main: 'Restart the main agent',
  retry_attachment: 'Retry an attachment',
  schedule_propose: 'Propose a scheduled job',
  schedule_rerun: 'Run a scheduled job again',
  schedule_run_done: 'Finish a scheduled run',
  schedule_run_now: 'Run a scheduled job now',
  schedule_run_start: 'Start a scheduled run',
  schedules_list: 'List your scheduled jobs',
  screen_apps: 'List the apps on screen',
  screen_click: 'Click on the screen',
  screen_key: 'Press a key',
  screen_open_app: 'Open an app',
  screen_scroll: 'Scroll the screen',
  screen_shot: 'Take a screenshot',
  screen_type: 'Type on the screen',
  search_messages: 'Search your chats',
  set_status: 'Set the status line',
  set_thread_instructions: "Change a thread's instructions",
  settings_read: 'Read your Talos settings',
  share_page: 'Share a page or file by link',
  slack_reply: 'Reply in Slack as the bot',
  slack_whoami: 'See which Slack bot replies',
  talos_help: 'Look in Talos Help',
  talos_mod_hello: 'Greet the Talos mod',
  talos_mod_sync: 'Sync with the Talos mod',
  thread_session: 'Change how a thread runs',
  wake_me: 'Schedule a wake-up',
}

export type TalosToolWords = { title: string; lines: string[] }

/** A shown part: marked like the raw preview, and undefined when it is longer than `max` (never cut). */
const part = (text: string, max: number): string | undefined => {
  const t = permissionVisibleText(text)
  return [...t].length <= max ? t : undefined
}

/** The JSON text of a value: strings keep their quotes, null is `null`, numbers and booleans stay bare. Undefined when it has none. */
const jsonOf = (v: unknown): string | undefined => {
  try {
    return JSON.stringify(v)
  } catch {
    return undefined
  }
}

const parse = (preview: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(preview)
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined
    return hasDuplicateJsonKey(preview) ? undefined : (v as Record<string, unknown>)
  } catch {
    return undefined
  }
}

/** The label of each setting row, when exactly one row has it (a shared label would name two settings the same). */
const ROW_LABELS: ReadonlyMap<string, string> = (() => {
  const count = new Map<string, number>()
  for (const p of AGENT_SETTING_PATHS)
    if (p !== 'threads') count.set(labelOfPath(p), (count.get(labelOfPath(p)) ?? 0) + 1)
  return new Map(
    AGENT_SETTING_PATHS.filter((p) => p !== 'threads' && count.get(labelOfPath(p)) === 1).map((p) => [
      p,
      labelOfPath(p),
    ]),
  )
})()

/** The settings card's name for a path: only a setting row with a label of its own; a thread or unknown path keeps its raw path. */
const nameOf = (path: string): string => ROW_LABELS.get(path) ?? path

/**
 * The settings card's words for a value, or undefined to show its JSON text. Used only when they differ from the plain value and from
 * the JSON text, and no other probe value reads the same (two values with one description would hide which one is meant).
 */
function valueWords(path: string, value: unknown, json: string): string | undefined {
  if (!ROW_LABELS.has(path)) return undefined
  try {
    const said = describeValue(path, value)
    if (typeof said !== 'string' || said === '' || said === String(value) || said === json) return undefined
    if (said.includes('undefined')) return undefined // the settings words for a value the setting cannot hold
    // a description that is itself a value of this setting (and reads the same) belongs to that other value too
    if (describeValue(path, said) === said) return undefined
    for (const other of [null, true, false, '', 0, 1, 'true', 'false', 'null', String(value), Number(value)]) {
      if (jsonOf(other) !== json && describeValue(path, other) === said) return undefined
    }
    return said
  } catch {
    return undefined
  }
}

function configWords(input: Record<string, unknown>): TalosToolWords | undefined {
  const known = new Set(['thread_id', 'reason', 'changes'])
  if (Object.keys(input).some((k) => !known.has(k))) return undefined
  const changes = input.changes
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > FIELDS_MAX) return undefined
  const rows: Array<{ name: string; value: string }> = []
  for (const c of changes) {
    if (typeof c !== 'object' || c === null || Array.isArray(c)) return undefined
    const o = c as Record<string, unknown>
    if (Object.keys(o).some((k) => k !== 'path' && k !== 'value') || typeof o.path !== 'string') return undefined
    const json = jsonOf(o.value)
    if (json === undefined) return undefined
    rows.push({ name: nameOf(o.path), value: valueWords(o.path, o.value, json) ?? json })
  }
  const lines: string[] = []
  for (const r of rows) lines.push(`${permissionVisibleText(r.name)} → ${permissionVisibleText(r.value)}`)
  for (const [key, label] of [
    ['reason', 'Why'],
    ['thread_id', 'In thread'],
  ] as const) {
    const raw = input[key]
    if (raw === undefined) continue
    if (typeof raw !== 'string') return undefined
    lines.push(`${label}: ${permissionVisibleText(jsonOf(raw) ?? '')}`)
  }
  if (lines.some((l) => [...l].length > LINE_MAX)) return undefined
  if (rows.length !== 1) return { title: `Change ${rows.length} Talos settings`, lines }
  const name = part(rows[0]?.name ?? '', TITLE_VALUE_MAX)
  const value = part(rows[0]?.value ?? '', TITLE_VALUE_MAX)
  if (name === undefined || value === undefined) return undefined
  return { title: `Change a Talos setting: ${name} → ${value}`, lines }
}

const KEEP_JOB = 'Keep track of a longer job?'
const JOB_TITLES = [
  KEEP_JOB,
  'Mark a step of the longer job as done?',
  'Close the longer job before it is finished?',
  'Look at the steps of the longer job?',
  'Change the plan of the longer job?',
]
const JOB_LINE_MAX = 260 // a step's result may have 200 characters

/** A call of `job_steps`: the job and its steps one below the other, or what happens to the job that is open. */
function jobWords(input: Record<string, unknown>): TalosToolWords | undefined {
  const { thread_id, start, done, steps: plan, end, ...rest } = input
  if (Object.keys(rest).length > 0 || (end !== undefined && typeof end !== 'boolean')) return undefined
  if ([start, done, plan, end || undefined].filter((v) => v !== undefined).length > 1) return undefined
  const parts: [string, unknown][] = []
  let title = JOB_TITLES[end ? 2 : 3] as string
  if (start !== undefined) {
    if (typeof start !== 'object' || start === null) return undefined
    const { name, steps, ...more } = start as Record<string, unknown>
    if (Object.keys(more).length > 0 || !Array.isArray(steps) || steps.length > STEP_JOB_MAX_STEPS) return undefined
    title = KEEP_JOB
    parts.push(['Job', name], ...steps.map((s, i): [string, unknown] => [`Step ${i + 1}`, s]))
  } else if (done !== undefined) {
    title = JOB_TITLES[1] as string
    parts.push(['Result', done])
  } else if (plan !== undefined) {
    if (!Array.isArray(plan) || plan.length > STEP_JOB_MAX_STEPS) return undefined
    title = JOB_TITLES[4] as string
    parts.push(...plan.map((s): [string, unknown] => ['Still to do', s]))
  }
  if (thread_id !== undefined) parts.push(['In thread', thread_id])
  if (parts.some(([, v]) => typeof v !== 'string')) return undefined
  const lines = parts.map(([label, v]) => `${label}: ${permissionVisibleText(jsonOf(v) ?? '')}`)
  return lines.some((l) => [...l].length > JOB_LINE_MAX) ? undefined : { title, lines }
}

/** Plain title and summary lines for a call of a Talos-own tool that they show whole, or undefined (the raw card stays). */
export function talosToolWords(request: PermissionRequestT): TalosToolWords | undefined {
  if (!request.tool_name.startsWith(TALOS_TOOL_PREFIX)) return undefined
  const tool = request.tool_name.slice(TALOS_TOOL_PREFIX.length)
  if (!Object.hasOwn(TITLES, tool)) return undefined
  if (permissionHiddenReasons(request).length > 0) return undefined
  const input = parse(request.input_preview)
  if (!input) return undefined
  if (tool === 'config_propose') return configWords(input)
  if (tool === 'job_steps') return jobWords(input)
  const entries = Object.entries(input)
  if (entries.length > FIELDS_MAX) return undefined
  const lines: string[] = []
  for (const [k, v] of entries) {
    const json = jsonOf(v)
    if (json === undefined) return undefined
    const line = `${permissionVisibleText(k)}: ${permissionVisibleText(json)}`
    if ([...line].length > (tool === 'handoff' ? HANDOFF_LINE_MAX : LINE_MAX)) return undefined
    lines.push(line)
  }
  return { title: TITLES[tool] as string, lines: lines.length > 0 ? lines : ['No details.'] }
}

/** The words for a permission card (checked as the protocol composes it), or undefined for another card or tool. */
export function talosToolWordsOf(card: CardT): TalosToolWords | undefined {
  const r = permissionRequestOf(card)
  return r ? talosToolWords(r) : undefined
}

/** Talos's tools that only read chats or notes, or pass on the words the card shows: with the parts that change nothing a person decides. */
const SAYS_ITSELF: ReadonlyMap<string | undefined, readonly string[]> = new Map([
  [TITLES.handoff, ['type', 'task', 'to_thread_id']],
  [TITLES.list_threads, []],
  [TITLES.memory_lookup, []],
  [TITLES.memory_note_read, ['root']],
  [TITLES.read_thread, ['limit', 'before', 'short', 'message']],
  [TITLES.schedules_list, ['full']],
  [TITLES.search_messages, ['from', 'limit']],
  [TITLES.settings_read, []],
])
/** What a tool that takes nothing, or only which one is meant, reads: its title alone doesn't say that it changes nothing. */
const ONLY_READ: ReadonlyMap<string | undefined, string> = new Map([
  [TITLES.list_threads, 'Only reads the list of your threads.'],
  [TITLES.memory_note_read, 'Only reads one of your notes.'],
  [TITLES.schedules_list, 'Only reads your reminders and other scheduled jobs.'],
  [TITLES.settings_read, 'Only reads your Talos settings.'],
])

/** Such a call, shown whole in Talos's own words: no AI's reading of it changes the card, and a word in it is only a word. */
export function saysItself(card: CardT): boolean {
  const words = talosToolWordsOf(card)
  return words !== undefined && SAYS_ITSELF.has(words.title) && !faceWords(words).unsure
}

/** The parts of a Talos tool's call that mean something to a person, by the tools' own names for them. */
const PART_LABELS: Readonly<Record<string, string>> = {
  text: 'Message',
  message: 'Message',
  body: 'Message',
  note: 'Note',
  question: 'Question',
  title: 'Title',
  subject: 'Title',
  name: 'Name',
  query: 'Looks for',
  reason: 'Why',
  why: 'Why',
  instructions: 'Instructions',
  prompt: 'What it is told to do',
  destination: 'To',
  to: 'To',
  url: 'Address',
}
const MODE_WORDS: Readonly<Record<string, string>> = {
  auto: 'From now on: your agent asks you only about risky things.',
  ask: 'From now on: your agent asks you each time.',
  bypass: 'From now on: your agent never asks you again, whatever it does.',
}
/**
 * A wake-up's `at` as a day and a time, as written: without a zone it is the Mac's own clock. Undefined (the text stays) for another
 * form, a time that is not on the calendar, seconds, or a zone whose clock is not this device's then.
 */
function wakeTime(json: string): string | undefined {
  const [, at = '', zone = ''] = /^"(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::00)?(Z|[+-]\d\d:\d\d)?"$/.exec(json) ?? []
  const day = new Date(`${at}:00Z`) // read and written in one zone, so nothing is converted
  if (!at || Number.isNaN(day.getTime()) || !day.toISOString().startsWith(at)) return undefined
  if (zone && Date.parse(`${at}:00${zone}`) !== Date.parse(`${at}:00`)) return undefined
  const say = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { ...o, timeZone: 'UTC' }).format(day)
  const date = say({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
  return `${date}, ${say({ hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ')}`
}
/** Quote marks inside the words are plain ones here; Details keeps the call as it was sent. */
const text = (json: string): string =>
  /^".*"$/s.test(json)
    ? `\u201c${json.slice(1, -1).replace(/\\(["\\])/g, (both, mark) => (mark === '"' ? mark : both))}\u201d`
    : json

export type FaceWords = {
  title: string
  lines: string[]
  /** Something that decides the call has no name for a person: the card then says that Talos can't tell. */
  unsure: boolean
}
/**
 * The same words for the face of a card, where no field name and no data stand: what they leave out is in Details, and a line says so.
 * `threadName`: a thread's name by its id, for the thread that is read; one the app doesn't know is named as the call names it.
 */
export function faceWords(
  { title, lines }: TalosToolWords,
  threadName?: (id: string) => string | undefined,
): FaceWords {
  const reads = ONLY_READ.get(title)
  const out: string[] = []
  let more = false
  let unsure = false
  const wake = title === TITLES.wake_me
  const cancels = wake && lines.some((l) => l.startsWith('cancel: '))
  // only a settings call has setting lines, and they come first; an arrow anywhere else is a word of the text
  const settings = title.startsWith('Change a Talos setting: ')
    ? 1
    : Number(/^Change (\d+) Talos settings$/.exec(title)?.[1] ?? 0)
  for (const [i, line] of lines.entries()) {
    const setting = i < settings ? /^(.*?) \u2192 (.*)$/s.exec(line) : null
    const [, key = '', json = ''] = /^([\w $-]+): (.*)$/s.exec(line) ?? []
    if (line === 'No details.') continue
    if (JOB_TITLES.includes(title) && key !== 'In thread') out.push(`${key}: ${text(json)}`)
    else if (wake && key === 'at' && /^"/.test(json)) out.push(`When: ${wakeTime(json) ?? text(json)}`)
    else if (wake && key === 'in_minutes' && /^\d+$/.test(json))
      out.push(json === '1' ? 'In 1 minute' : `In ${json} minutes`)
    else if (wake && key === 'cancel' && lines.length === 1) more = true
    else if (setting) {
      const [, name = '', value = ''] = setting
      // a setting without a name of its own is shown by its path in the settings file
      if (/[._]/.test(name) || /^[a-z]/.test(name)) unsure = true
      else out.push(/^[[{]/.test(value) ? `${name}: a new value, shown in Details` : `${name}: ${text(value)}`)
    } else if (key === 'mode' && title === TITLES.permission_mode) {
      const mode = MODE_WORDS[json.slice(1, -1)]
      if (mode) out.push(mode)
      else unsure = true
    } else if (key === 'thread_id' && title === TITLES.read_thread && /^"/.test(json)) {
      const name = threadName?.(json.slice(1, -1))
      out.push(`Thread: ${text(name === undefined ? json : `"${name}"`)}`)
    } else if (key === 'id' && title === TITLES.schedules_list && /^"/.test(json)) out.push(`Job: ${text(json)}`)
    else if (key === 'path' && title === TITLES.memory_note_read && /^"/.test(json))
      out.push(`Note: ${text(json.replace(/^".*\/(?=[^/]+"$)/s, '"'))}`)
    else if (key === 'older' && title === TITLES.read_thread) {
      if (json === 'true') out.push('Also what was written before it became a project')
      else more = true
    } else if (key === 'Why') out.push(`Why, in your agent's words: ${text(json)}`)
    else if (key === 'thread_id' || key === 'In thread' || SAYS_ITSELF.get(title)?.includes(key)) more = true
    else if (Object.hasOwn(PART_LABELS, key) && /^"/.test(json)) out.push(`${PART_LABELS[key]}: ${text(json)}`)
    else unsure = true
  }
  if (title === KEEP_JOB)
    out.push("After a restart your agent goes on from this list. A yes here doesn't approve the steps themselves.")
  // beside a part without a name this would be more than Talos knows
  if (reads !== undefined && !unsure) out.unshift(reads)
  if (more) out.push('There is a little more to this in Details.')
  return {
    title: cancels
      ? 'Cancel a wake-up'
      : title.startsWith('Change a Talos setting') && (unsure || /\u2192 [[{]/.test(title))
        ? 'Change Talos settings'
        : title.replace(/ \u2192 (.*)$/s, (_, v: string) => ` to ${text(v)}`),
    lines: out,
    unsure,
  }
}
