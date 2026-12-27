// composeScheduleCard() (docs/SCHEDULES.md S8.2, S9 N4): the whole `kind:'schedule'` Card from its inputs. Pure: the
// bridge calls it to mint the card, the web tests render its output directly, and the capture step asserts that the
// real bridge's `card.create` equals it for the same inputs.
import { payloadHash } from './canonical.ts'
import { riskForTrust } from './config.ts'
import { MAX_FRAME_BYTES } from './errors.ts'
import { heartbeatMuteOnlyChange } from './heartbeat.ts'
import { heartbeatSection } from './heartbeat-card.ts'
import { bindingFrom, type CardT } from './models.ts'
import {
  DISPLAY_LIMITS,
  type JobMetaT,
  metaForDisplay,
  runsInSession,
  SCHEDULE_CARD_SCHEMA,
  type ScheduleCardPayloadT,
  type ScheduleChangeT,
  type SchedulePreviewT,
  type ScheduleT,
  type ScheduleWhenT,
  safeLine,
} from './schedules.ts'
import {
  ACTING_BYTES_MAX,
  actingList,
  asPair as asPairWith,
  baseCuts,
  boundedWords,
  CAN_ACT_WORDS,
  DETAILS_JSON_BYTES_MAX,
  detailFields,
  GUARD_CUT_NOTE,
  GUARD_MAYBE_CUT_NOTE,
  leftRules,
  PROMPT_CUT_NOTE,
  TOOL_CUT_LINE,
  TOOL_DIFF_MAX,
  toolListCut,
  toolsCanAct,
  toolWord,
} from './schedules-card-details.ts'
import { beforeUpToCut, lineDiff } from './schedules-diff.ts'
import { type JobTriggers, runsWithTriggers, triggerLines } from './schedules-triggers.ts'
import { clipUnits } from './untrusted.ts'

export { baseCuts }

export const SCHEDULE_CARD_BODY_MAX_BYTES = 16 * 1024
export const SCHEDULE_CARD_TRUNCATED = '… full text below'
export const SCHEDULE_FULL_WARNING = 'Runs unattended with full permissions: it can do anything you can on this Mac.'
// Owner call O2: a background card lives a day, like a chat card (it used to be 30 minutes, unseen).
const EXPIRY_S = { chat: 86_400, background: 86_400 } as const

/**
 * The job as it is now (update, delete, adopt), from ONE `detail` call: its `schedule.etag` must be the change's
 * `base_etag` (update, delete) and its `schedule.content_hash` the adopt's `content_hash`, or the composer refuses (F4).
 * For adopt, `prompt`/`guard` are what's on disk.
 */
export type ScheduleCardBase = {
  schedule: ScheduleT
  prompt: string
  guard: string | null
  /** Chronos cut the prompt at 64 KiB before it reached the card: the end is not shown (#1763). */
  prompt_truncated?: boolean
  /** Whether Chronos cut the guard at 16 KiB; absent when it did not say (#2140). */
  guard_truncated?: boolean | undefined
  /** The job's event triggers as the scheduler reads them (#2395). Absent: none, or a Chronos that sends only `triggers_count`. */
  triggers?: readonly unknown[]
}

/**
 * What Chronos's approved record holds (N7). `fields` are the hashed record fields as approved; when the scheduler
 * doesn't record them (Chronos 0.3.0-rc1 keeps only prompt and guard) the adopt card lists today's values instead.
 */
export type ScheduleApproved = {
  prompt: string
  guard: string | null
  fields?: Partial<Pick<ScheduleT, 'kind' | 'runner' | 'permissions' | 'allowed_tools' | 'model'>> & {
    command?: string | null
  }
  /** The meta as approved, if the scheduler ever records it (Chronos 0.4 does not). Lets an adopt card show what moved. */
  meta?: unknown
  /**
   * The permissions mode and allowed tools as approved (#1765). Absent when the approval was recorded before Chronos kept them:
   * the card then says the approved tools are unknown, never "unchanged". Ignored when `fields` is present.
   */
  tools?: { permissions: ScheduleT['permissions']; allowed_tools: string[] }
  /** How many event triggers the approved job had (#2439). Absent: none, or an approval from before Chronos kept the number. */
  triggers_count?: number
}

/** Thrown when the card would show one version and bind another (F4). The bridge re-reads and retries; never mints. */
export class ScheduleCardBindingError extends Error {}

const ADOPT_FIELDS = ['kind', 'runner', 'permissions', 'allowed_tools', 'model'] as const

/**
 * The "Proposed by" line. An adopt is the owner's tap on an outside change, not something typed into the form, so it says where
 * the change came from. Only the words differ: the wire `proposed_by` stays 'owner_form', which older apps accept.
 */
function proposedByWords(op: string, opts: { proposedBy: 'agent' | 'owner_form'; agentName: string }): string {
  if (opts.proposedBy === 'agent') return opts.agentName
  return op === 'adopt' ? 'Changed outside the app' : 'your form'
}

export type ComposeScheduleCardOpts = {
  cardId: string
  /** Thread the card is posted in. */
  threadId: string
  /** created_at, ISO. */
  now: string
  /** 'chat' for form-minted cards and agent proposals that answer an owner message; 'background' otherwise. */
  origin: 'chat' | 'background'
  proposedBy: 'agent' | 'owner_form'
  agentName: string
  /** From the adapter's validate (null for delete). */
  expectedEtag: string | null
  /** The `schedule.patch` frame id for form-minted cards, else null. */
  clientRef: string | null
  /** Label for a result thread; `null` means the default thread. */
  threadName: (threadId: string | null) => string
  /** The current job. Required for update, delete and adopt; null for create. */
  base: ScheduleCardBase | null
  /** The agent's reason, shown as the summary. */
  reason?: string
  supersedes?: string
  /** Trust mode on at the Mac: the card is low (no passkey). Absent = the S8.2 rule, byte-identical to before. */
  trust?: boolean
  /**
   * The proposal came from a thread's own session (docs/OPTION-C.md "Thread schedules"): its thread's name. The card then names
   * that session, says where the job runs, and uses the Approve / Not now buttons. Absent = the card is byte-identical to before.
   */
  sessionName?: string
  /** The person's first job is one their live agent does in the chat: the buttons speak of a reminder. */
  reminder?: boolean
  /**
   * Whether the installed Chronos can give a background job its memory: `ok` (its version says "memory"), `too_old`, or `not_found`
   * (no Chronos at all). The card of a background job with memory on says which, plainly. Absent = as if it can (a session job never
   * needs it).
   */
  chronosMemory?: 'ok' | 'too_old' | 'not_found'
}

type Effective = Pick<
  ScheduleT,
  | 'name'
  | 'runner'
  | 'permissions'
  | 'allowed_tools'
  | 'model'
  | 'enabled'
  | 'thread_id'
  | 'catchup_min'
  | 'notify'
  | 'memory'
>

function effective(change: ScheduleChangeT, base: ScheduleCardBase | null): Effective {
  const cur: Partial<Effective> = base ? base.schedule : {}
  const fallback: Effective = {
    name: change.op === 'create' ? change.draft.name : change.id,
    runner: 'session',
    permissions: 'full',
    allowed_tools: [],
    model: null,
    enabled: true,
    thread_id: null,
    catchup_min: 180,
    notify: 'failure',
    memory: false,
  }
  const now = { ...fallback, ...cur }
  if (change.op === 'create') return { ...now, ...pickEffective(change.draft) }
  if (change.op === 'update') return { ...now, ...pickEffective(change.set) }
  return now
}

function pickEffective(o: Partial<Record<keyof Effective, unknown>>): Partial<Effective> {
  const out: Record<string, unknown> = {}
  for (const k of [
    'name',
    'runner',
    'permissions',
    'allowed_tools',
    'model',
    'enabled',
    'thread_id',
    'catchup_min',
    'notify',
    'memory',
  ] as const) {
    if (o[k] !== undefined) out[k] = o[k]
  }
  return out as Partial<Effective>
}

/**
 * What a job with memory on keeps (docs/SCHEDULES.md S3.8). It is a line of the card's body, not a row of its destination: a
 * schedule card already fills the six destination rows a card can have, and a job without memory has no such line, so its card
 * is as it always was.
 */
const MEMORY_ON = 'on (keeps its last 3 results and a notepad of up to 2 KB between runs)'
const MEMORY_RESULTS_ONLY = "on (reads its last 3 results; can't keep notes)"
/** What switching memory on does, in the card's own words: it widens every future prompt. */
const MEMORY_WIDENS = "Future runs will see the last 3 results and this job's notepad."
const MEMORY_WIDENS_RESULTS = 'Future runs will see the last 3 results.'
/** A background job with full permissions runs with nobody watching; a notepad it reads and rewrites is read and written unseen. */
const MEMORY_UNATTENDED =
  'This job runs unattended, with full permissions: nobody watches a run that reads or rewrites this memory.'
/** A command job is a script: it gets the notepad and the results as files in a folder of its own, and may rewrite the notepad. */
const MEMORY_COMMAND =
  'The command gets them as files (TALOS_MEMORY_DIR) and may rewrite the notepad through TALOS_MEMORY_NOTEPAD_OUT.'
const MEMORY_TOO_OLD =
  'Your Chronos is too old to give background jobs memory: a newer Chronos is needed, and until you update it this job gets none.'
const MEMORY_NO_CHRONOS = 'Chronos was not found on this Mac, so a background job gets no memory until it is installed.'
const needsChronosLine = (c: ComposeScheduleCardOpts['chronosMemory']): string[] =>
  c === 'too_old' ? [MEMORY_TOO_OLD] : c === 'not_found' ? [MEMORY_NO_CHRONOS] : []

/** How a job's memory works: in the session's prompt, as results only, as files for a command, or unattended with full permissions. */
function memoryKind(j: { runner: string; permissions: string }): 'session' | 'results' | 'command' | 'unattended' {
  if (runsInSession(j)) return 'session'
  return j.permissions === 'restricted' ? 'results' : j.permissions === 'command' ? 'command' : 'unattended'
}

/** The lines about memory for a job that ends up with it on: what it keeps, what it widens, who is watching, what it needs. */
function memoryBody(
  j: { runner?: string | undefined; permissions?: string | undefined },
  chronosMemory: ComposeScheduleCardOpts['chronosMemory'],
  head: string | null,
): string[] {
  const inSession =
    j.runner === undefined ||
    j.permissions === undefined ||
    runsInSession({ runner: j.runner, permissions: j.permissions })
  const restricted = j.permissions === 'restricted'
  const keeps = restricted ? MEMORY_RESULTS_ONLY : MEMORY_ON
  const lines = [
    head === null ? `Memory: ${keeps}` : restricted ? `${head}, reads its last 3 results; can't keep notes` : head,
  ]
  lines.push(restricted ? MEMORY_WIDENS_RESULTS : MEMORY_WIDENS)
  if (j.permissions === 'command') lines.push(MEMORY_COMMAND)
  if (!inSession && !restricted) lines.push(MEMORY_UNATTENDED)
  if (!inSession) lines.push(...needsChronosLine(chronosMemory))
  return lines
}

export { CAN_ACT_WORDS, toolsCanAct }

/**
 * The "As" words. A restricted job lists its real tools, the warning first, clipped to `max` characters with "… N more" so the
 * card stays under the 500-character destination cap; the full list is in the card's bound payload (change, preview).
 */
export function permissionWords(p: ScheduleT['permissions'], tools: readonly string[], max = 500): string {
  if (p === 'full') return 'Full permissions, nobody watching'
  if (p === 'restricted') {
    const head = `${toolsCanAct(tools) ? `${CAN_ACT_WORDS} ` : ''}Only these tools: `
    if (!tools.length) return `${head}no tools`
    const all = `${head}${tools.join(', ')}`
    if (all.length <= max) return all
    // clipped: the tools that can act come first, so a harmless run of tools never pushes one out (#1763)
    const ordered = [...tools.filter((t) => toolsCanAct([t])), ...tools.filter((t) => !toolsCanAct([t]))]
    for (let n = tools.length - 1; n >= 0; n--) {
      const rest = tools.length - n
      const text = `${head}${ordered.slice(0, n).join(', ')}${n ? ' ' : ''}… ${rest} more`
      if (text.length <= max) return text
    }
    return `${head}… ${tools.length} more`.slice(0, max)
  }
  return 'A command (edited on the Mac)'
}

/** On an adopt card when the job on disk may use a tool it was not approved for (a tool that can act, or a move to full). */
export const WIDENED_WARNING = 'Wider than approved: this job can now use tools or permissions it was not approved for.'
/** On an adopt card for a limited job whose approved tools are not on record: nothing can be compared. */
const COMMAND_LINE = 'Command: edited at the Mac (not shown here; review it at the Mac first)'
/** The card warning for a job whose approved tools are unknown but whose tools can act (or that runs a command). */
export const TOOLS_UNKNOWN_WARNING =
  'Approved tools are not on record, and this job can run commands or change files: check every tool.'
const TOOLS_UNKNOWN_WORDS =
  'Approved tools: unknown (the approval was recorded before the scheduler kept them). Check every tool below.'

/**
 * What an outside edit did to a job's tools and permissions, against what was approved (#1765): the widening call-out first,
 * then each added tool as "+ tool" and each dropped one as "- tool". Whole lists, never clipped (they are compared and bound).
 */
function toolsDiff(
  was: NonNullable<ScheduleApproved['tools']>,
  cur: ScheduleT,
  full = true,
): { text: string; widened: boolean } {
  const lines: string[] = []
  const wasList = was.permissions === 'restricted' ? was.allowed_tools : []
  const nowList = cur.permissions === 'restricted' ? cur.allowed_tools : []
  // a job approved with full permissions already held every tool: going to a list can only narrow it
  const added = was.permissions === 'full' ? [] : [...new Set(nowList)].filter((t) => !wasList.includes(t))
  const removed = [...new Set(wasList)].filter((t) => !nowList.includes(t))
  const acting = added.filter((t) => toolsCanAct([t]))
  const toFull = cur.permissions === 'full' && was.permissions !== 'full'
  // the app clips a long list on the way in (200 tools, 200 characters each): a tool past the cut is not in `cur`, so it can
  // not show as added. Say so and treat it as wider, rather than read as "unchanged" (#1770)
  const cutList =
    cur.permissions === 'restricted' &&
    (cur.allowed_tools.length >= DISPLAY_LIMITS.allowed_tools ||
      cur.allowed_tools.some((t) => t.length >= DISPLAY_LIMITS.tool))
  if (cutList)
    lines.push(
      'Tool list cut: only the first 200 tools (200 characters each) are shown. Tools past the cut are not compared; check them at the Mac.',
    )
  // a command is edited at the Mac and never shown here: moving to one can never read as a narrowing
  const toCommand = cur.permissions === 'command' && was.permissions !== 'command'
  if (toFull) lines.push('Wider than approved: it now runs with full permissions.')
  if (toCommand) lines.push('Wider than approved: it now runs a command (edited at the Mac, not shown here).')
  if (acting.length) lines.push(`Wider than approved. ${CAN_ACT_WORDS} New: ${actingList(acting)}`) // the tools that widen it come first, bounded by bytes: the rest is in the fields below
  if (was.permissions !== cur.permissions) {
    const pair = asPair(was, cur, full)
    lines.push(`As: ${pair.before} → ${pair.after}`)
  }
  // shown bounded (#1763): the whole added and removed lists stay in the fields below
  const room = (items: string[], sign: string) => {
    if (full || (items.join('').length <= TOOL_DIFF_MAX && utf8(items.join('')) <= ACTING_BYTES_MAX))
      return items.map((t) => `${sign} ${t}`)
    const shown: string[] = []
    let used = 0
    for (const t of items) {
      if (used + t.length > TOOL_DIFF_MAX || used + utf8(t) > ACTING_BYTES_MAX) break
      shown.push(`${sign} ${t}`)
      used += utf8(t)
    }
    return [...shown, `${sign} … ${items.length - shown.length} more (full list below)`]
  }
  lines.push(...room(added, '+'), ...room(removed, '-'))
  const same = was.permissions === cur.permissions && !added.length && !removed.length
  return {
    text: same && !cutList ? 'Tools: unchanged' : `Tools (approved → on disk now):\n${lines.join('\n')}`,
    widened: toFull || toCommand || acting.length > 0 || cutList,
  }
}

export function runnerWords(r: ScheduleT['runner']): string {
  if (r === 'session') return 'In your live session'
  if (r === 'headless') return 'In the background'
  return 'Session, with a background backup (set outside Talos)'
}

/**
 * S8.2 risk rule. High when the change creates, deletes, adopts or turns a job on; changes the prompt, model or runner;
 * sets permissions to full; or adds an allowed tool. Everything else narrows or moves approved behaviour: low.
 * An update with no base to compare against is high (fail closed).
 */
export function scheduleCardRisk(
  change: ScheduleChangeT,
  base: ScheduleCardBase | null,
  /** The card's clock (ISO). A heartbeat mute is low risk only when it ends within 30 days of it; without one it is high. */
  now?: string,
): 'low' | 'high' {
  if (change.op !== 'update') return 'high'
  if (!base) return 'high'
  const s = change.set
  const cur = base.schedule
  if (s.enabled === true && !cur.enabled) return 'high'
  // switching memory on widens everything every future prompt carries: always the owner's card, like turning a job on
  if (s.memory === true && cur.memory !== true) return 'high'
  if (s.prompt !== undefined && s.prompt !== base.prompt) return 'high'
  if (s.model !== undefined && s.model !== cur.model) return 'high'
  if (s.runner !== undefined && s.runner !== cur.runner) return 'high'
  if (s.permissions === 'full' && cur.permissions !== 'full') return 'high'
  if (s.allowed_tools?.some((t) => !cur.allowed_tools.includes(t))) return 'high'
  // several fire times replaced by one: a silent loss of runs the owner approved
  if (s.when !== undefined && cur.when.type === 'times' && s.when.type !== 'times') return 'high'
  // meta is in content_hash (Chronos holds the job when it changes), so a change to it is never "just a setting"
  // (a heartbeat change that only adds short, exact-key mutes or removes mutes can only quiet items, so it is low: HB1b)
  if (
    s.meta !== undefined &&
    JSON.stringify(s.meta) !== JSON.stringify(cur.meta ?? null) &&
    !heartbeatMuteOnlyChange(cur.meta, s.meta, now)
  )
    return 'high'
  return 'low'
}

/** "09:45, 12:15, 14:45, 17:15 (weekdays)" for a times job, else null. Days as Chronos prints them: words or integers. */
function slotsWords(w: ScheduleWhenT | undefined | null): string | null {
  if (!w || w.type !== 'times') return null
  const days =
    typeof w.days === 'string'
      ? w.days
      : w.days.every((d) => typeof d === 'string')
        ? w.days.map((d) => safeLine(String(d))).join(', ')
        : `days ${w.days.map((d) => safeLine(String(d))).join(', ')}`
  return `${w.times.join(', ')} (${days})`
}

/** "4 a day: 09:45, 12:15, 14:45, 17:15 (weekdays)" for a times job, else null. */
function timesWords(w: ScheduleWhenT | undefined | null): string | null {
  const s = slotsWords(w)
  return s === null || !w || w.type !== 'times' ? null : `${w.times.length} a day: ${s}`
}

function whenOf(change: ScheduleChangeT, base: ScheduleCardBase | null): ScheduleWhenT | undefined {
  if (change.op === 'create') return change.draft.when
  if (change.op === 'update' && change.set.when !== undefined) return change.set.when
  return base?.schedule.when
}

/** The `Times:` line of a card: the list the owner is approving, in full (the destination row holds only Chronos's words). */
function timesLine(change: ScheduleChangeT, base: ScheduleCardBase | null): string | null {
  const after = timesWords(whenOf(change, base))
  const was = base?.schedule.when
  if (after === null) {
    // a job that fired several times a day is being given one time: say so plainly
    if (change.op === 'update' && change.set.when !== undefined && was?.type === 'times')
      return `Times: replaces ${was.times.length} times a day with one (was ${timesWords(was)})`
    return null
  }
  const before = change.op === 'update' && change.set.when !== undefined ? timesWords(was) : null
  return before !== null && before !== after ? `Times: ${before} → ${after}` : `Times: ${after}`
}

const META_HEAD = 'Meta (approved with the job'
/** Compact when the indented form would crowd the prompt out of the body. */
function metaPretty(m: JobMetaT): string {
  const c = metaForDisplay(m)
  const pretty = JSON.stringify(c, null, 2)
  return utf8(pretty) > 8000 ? JSON.stringify(c) : pretty
}

/**
 * `meta` is part of content_hash, so every card that approves, changes, removes or adopts a job shows it, ahead of the
 * prompt so a long prompt can't push it off the card. Its strings are untrusted: every control, hidden and bidi character
 * shows as a visible `⟦U+XXXX⟧` escape (never dropped, never a space) and the text is JSON-quoted, so nothing in one can start a
 * line of the card or pass for another key.
 */
function metaOnlySection(change: ScheduleChangeT, base: ScheduleCardBase | null): string | null {
  const cur = base?.schedule.meta
  if (change.op === 'update' && change.set.meta !== undefined) {
    if (change.set.meta === null) return cur ? `Meta: removed. It was:\n${metaPretty(cur)}` : null
    const after = metaPretty(change.set.meta)
    const d = lineDiff(cur ? metaPretty(cur) : '', after)
    // the whole new meta, then what moved: a diff alone shows only the lines near a change, and all of it is approved
    return d ? `${META_HEAD}):\n${after}\nChanged in the meta:\n${d}` : `${META_HEAD}, unchanged):\n${after}`
  }
  const m = change.op === 'create' ? change.draft.meta : cur
  if (!m) return null
  return `${META_HEAD}${change.op === 'update' ? ', unchanged' : ''}):\n${metaPretty(m)}`
}

/** The Heartbeat rows (if any), then the whole meta they summarise. */
function metaSection(
  change: ScheduleChangeT,
  base: ScheduleCardBase | null,
  approved: ScheduleApproved | null = null,
): string | null {
  const parts = [heartbeatRows(change, base, approved), metaOnlySection(change, base)].filter((p) => p !== null)
  return parts.length ? parts.join('\n\n') : null
}

/** The Heartbeat rows (HB1b) when the job is or becomes a heartbeat: placed ahead of the full meta they summarise. */
function heartbeatRows(
  change: ScheduleChangeT,
  base: ScheduleCardBase | null,
  approved: ScheduleApproved | null,
): string | null {
  if (change.op === 'delete') return null
  const cur = base?.schedule
  const metaSet = change.op === 'update' && change.set.meta !== undefined
  const after =
    change.op === 'create' ? change.draft.meta : metaSet ? (change as { set: { meta?: unknown } }).set.meta : cur?.meta
  const moved = change.op === 'update' && change.set.when !== undefined
  const none = '(this job does not fire several times a day)'
  return heartbeatSection({
    op: change.op,
    after,
    before: change.op === 'update' ? (cur?.meta ?? null) : change.op === 'adopt' ? approved?.meta : undefined,
    metaSet,
    slotsAfter: slotsWords(whenOf(change, base)) ?? none,
    slotsBefore: moved ? (slotsWords(cur?.when) ?? none) : undefined,
  })
}

/** Bytes kept free below the frame limit for the frame's own envelope and what the bridge may add to a card (a warning). */
const FRAME_MARGIN_BYTES = 8_192
const utf8 = (s: string) => new TextEncoder().encode(s).length
const asPair = (was: Parameters<typeof asPairWith>[0], now: Parameters<typeof asPairWith>[1], full: boolean) =>
  asPairWith(was, now, full, permissionWords)

/** Kept free for the line that names what is only on the Mac: added to a body that just fits, it would push the end off unsaid (#1763). */
const CUT_LINE_ROOM = 256

/** Caps text at `max` UTF-8 bytes, ending with "… full text below" when cut. */
export function capBody(text: string, max = SCHEDULE_CARD_BODY_MAX_BYTES, marker = SCHEDULE_CARD_TRUNCATED): string {
  if (utf8(text) <= max) return text
  const tail = `\n${marker}`
  const room = max - utf8(tail)
  let out = ''
  let used = 0
  for (const ch of text) {
    const b = utf8(ch)
    if (used + b > room) break
    out += ch
    used += b
  }
  return `${out}${tail}`
}

function changeLines(
  change: ScheduleChangeT & { op: 'update' },
  base: ScheduleCardBase | null,
  opts: ComposeScheduleCardOpts,
  preview: SchedulePreviewT,
  full: boolean,
): string[] {
  const cur = base?.schedule
  const s = change.set
  const lines: string[] = []
  const row = (label: string, before: string | undefined, after: string) =>
    lines.push(`${label}: ${before ?? '(unknown)'} → ${after}`)
  const yes = (b: boolean) => (b ? 'on' : 'off')
  if (s.name !== undefined) row('Name', cur?.name, s.name)
  if (s.description !== undefined) row('Description', cur?.description, s.description || '(none)')
  if (s.when !== undefined) row('Schedule', cur?.when_text, preview.when_text)
  const tl = s.when === undefined ? null : timesLine(change, base)
  if (tl) lines.push(tl)
  if (s.catchup_min !== undefined) row('Catch-up', cur ? `${cur.catchup_min} min` : undefined, `${s.catchup_min} min`)
  if (s.enabled !== undefined) row('On', cur ? yes(cur.enabled) : undefined, yes(s.enabled))
  if (s.runner !== undefined) row('Runs', cur ? runnerWords(cur.runner) : undefined, runnerWords(s.runner))
  if (s.permissions !== undefined || s.allowed_tools !== undefined) {
    const p = s.permissions ?? cur?.permissions ?? 'full'
    const t = s.allowed_tools ?? cur?.allowed_tools ?? []
    // the body shows the whole lists: a clipped pair could read the same and hide the change (only the As row is capped)
    const pair = asPair(cur, { permissions: p, allowed_tools: t }, full)
    row('As', pair.before, pair.after)
  }
  if (s.model !== undefined) row('Model', cur ? (cur.model ?? 'default') : undefined, s.model ?? 'default')
  if (s.notify !== undefined) row('Notify', cur?.notify, s.notify)
  if (s.thread_id !== undefined)
    row('Posts to', cur ? opts.threadName(cur.thread_id) : undefined, opts.threadName(s.thread_id))
  if (s.memory !== undefined) {
    const eff = effective(change, base)
    const head = `Memory: ${cur ? yes(cur.memory === true) : '(unknown)'} → ${yes(s.memory)}`
    if (!s.memory) lines.push(head)
    else if (cur?.memory === true) lines.push(head)
    else lines.push(...memoryBody(eff, opts.chronosMemory, head))
    if (s.memory && cur?.memory === true && !runsInSession(eff)) lines.push(...needsChronosLine(opts.chronosMemory))
  } else if (
    cur?.memory === true &&
    (s.runner !== undefined || s.permissions !== undefined || s.allowed_tools !== undefined)
  ) {
    // memory stays on, but where the job runs or what it may do changes what the memory is: say so, as switching it on would
    const eff = effective(change, base)
    if (memoryKind(eff) !== memoryKind(cur) && memoryKind(eff) !== 'session')
      lines.push(...memoryBody(eff, opts.chronosMemory, 'Memory: stays on'))
  }
  return lines
}

/** The create card's lines about memory: what it keeps and what it widens. */
function memoryLines(
  d: { runner?: string | undefined; permissions?: string | undefined },
  chronosMemory: ComposeScheduleCardOpts['chronosMemory'],
): string[] {
  return memoryBody(d, chronosMemory, null)
}

function settingsLines(
  d: {
    description: string
    enabled: boolean
    model: string | null
    notify: string
    catchup_min: number
    memory?: boolean | undefined
    runner?: string | undefined
    permissions?: string | undefined
  },
  chronosMemory?: ComposeScheduleCardOpts['chronosMemory'],
): string[] {
  return [
    `On: ${d.enabled ? 'on' : 'off (created switched off; turning it on needs another card)'}`,
    `Model: ${d.model ?? 'default'}`,
    `Notify: ${d.notify}`,
    `Catch-up: ${d.catchup_min} min`,
    ...(d.memory ? memoryLines(d, chronosMemory) : []),
    `Description: ${d.description || '(none)'}`,
  ]
}

function fieldWords(
  k: (typeof ADOPT_FIELDS)[number],
  s: Pick<ScheduleT, (typeof ADOPT_FIELDS)[number]>,
  full = true,
): string {
  if (k === 'model') return s.model ?? 'default'
  if (k === 'runner') return runnerWords(s.runner)
  if (k === 'permissions' || k === 'allowed_tools')
    return full
      ? permissionWords(s.permissions, s.allowed_tools, Infinity) // whole when compared
      : boundedWords(permissionWords, s.permissions, s.allowed_tools) // bounded when shown: can-act tools first
  return s.kind
}
const FIELD_LABEL = { kind: 'Kind', runner: 'Runs', permissions: 'As', allowed_tools: 'As', model: 'Model' } as const

/** The notes for a prompt or guard that reached the card cut (#1763). */
function cutNotes(base: ScheduleCardBase | null, o: { prompt: boolean; guard: boolean }): string[] {
  const c = baseCuts(base)
  return [
    ...(o.guard && c.guard ? [base?.guard_truncated ? GUARD_CUT_NOTE : GUARD_MAYBE_CUT_NOTE] : []),
    ...(o.prompt && c.prompt ? [PROMPT_CUT_NOTE] : []),
  ]
}

/**
 * When the "As" row clips the tool list and the body does not list the tools anywhere (the job's tools are not what this card
 * changes), a line that says how many there are, which can act, and where the whole list is (#1763). Null when not needed.
 */
function toolsPointerLine(
  change: ScheduleChangeT,
  approved: ScheduleApproved | null,
  base: ScheduleCardBase | null,
): string | null {
  const eff = effective(change, base)
  if (eff.permissions !== 'restricted' || eff.allowed_tools.length === 0) return null
  if (permissionWords(eff.permissions, eff.allowed_tools, Infinity).length <= 500) return null // the "As" row shows it whole
  const listed =
    change.op === 'create' ||
    change.op === 'delete' ||
    (change.op === 'update' && (change.set.permissions !== undefined || change.set.allowed_tools !== undefined)) ||
    (change.op === 'adopt' && !approved?.tools && !approved?.fields)
  if (listed) return null
  const acting = eff.allowed_tools.filter((t) => toolsCanAct([t]))
  const list = acting.length ? actingList(acting) : ''
  const more = list.endsWith('(full list below)')
  return `Tools on disk now: ${toolWord(eff.allowed_tools.length)}${acting.length ? `; some can do more than read (run commands, change files or use connected services): ${list}` : ''}${more ? '' : ' (full list below)'}`
}

/**
 * The approved rules against the ones on disk. When those were cut, the approved ones are compared only as far as they reach, so
 * rules past the cut are not shown as removed; the approved rules that leaves out are in `left`, null when there are none (#2140).
 */
function guardChanges(approved: string | null, base: ScheduleCardBase) {
  const now = base.guard ?? ''
  if (!baseCuts(base).guard) return { diff: lineDiff(approved ?? '', now), left: null }
  const { text, left } = beforeUpToCut(approved ?? '', now)
  return { diff: lineDiff(text, now), left: leftRules(left) }
}

/** The review card's standing-rules part; null when there is nothing to say. */
function guardPart(approved: string | null, base: ScheduleCardBase): string | null {
  const { diff, left } = guardChanges(approved, base)
  if (!baseCuts(base).guard) return diff ? `Standing rules:\n${diff}` : null
  // the rules left out come ahead of the diff: the new text can fill the body, and a removed rule must not fall below the cap
  return [`Standing rules (first 16 KiB):${diff ? '' : ' as approved.'}`, left?.short, diff].filter(Boolean).join('\n')
}

const triggersOf = (base: ScheduleCardBase | null): JobTriggers => ({
  list: base?.triggers,
  count: base?.schedule.triggers_count ?? 0,
})

function guardAndJob(guard: string | null, prompt: string, guardCut = false): string {
  return guard
    ? `--- standing rules (guard${guardCut ? ', first 16 KiB' : ''}) ---\n${guard}\n--- job ---\n${prompt}`
    : prompt
}

const NOTHING_STARTS_IT = 'nothing starts it by itself'

/**
 * What an adopt says when the approved job had event triggers and the one on disk has none (#2439); null otherwise. Without it, a job
 * that lost its last trigger reads like one that never had any. Said as "no longer starts on events" only of a job an event could
 * start. A job that runs a command, or only in the live session, is not started by an event as it is now; the job on disk may have been
 * something else when it was approved, so the line makes no claim about the past: it says what the approved version had, that this one
 * has none, and that as it is now an event could not start it.
 */
export function lastTriggerRemovedLine(
  now: Pick<ScheduleT, 'triggers_count' | 'when' | 'kind' | 'runner'>,
  approved: { triggers_count?: number } | null,
): string | null {
  const had = approved?.triggers_count ?? 0
  if (had === 0 || now.triggers_count > 0) return null
  const was = `the approved version had ${had} event trigger${had === 1 ? '' : 's'} (file, mail, GitHub or webhook), and this one has none`
  const never = eventsNeverStart(now)
  if (never) return `Event triggers removed: ${was}. As it is now, an event could not start it either (${never}).`
  const line = `This job no longer starts on events: ${was}.`
  return now.when.type === 'events' ? `${line} It has no clock schedule either, so ${NOTHING_STARTS_IT}.` : line
}

/** Why an event cannot start this job, or null when one can. */
function eventsNeverStart(job: Pick<ScheduleT, 'kind' | 'runner'>): string | null {
  if (job.kind === 'command') return "it runs a command, and Chronos doesn't start one from an event"
  return job.runner === 'session' ? 'it runs only in your live session' : null
}

function body(
  change: ScheduleChangeT,
  preview: SchedulePreviewT,
  approved: ScheduleApproved | null,
  opts: ComposeScheduleCardOpts,
  full = true,
): string {
  const base = opts.base
  switch (change.op) {
    case 'create': {
      // the normalized record exactly as it will be written (S8.2): settings first, then the meta, then the prompt
      // the tools go in the body too, can-act first when a long list is bounded: the destination row clips at 500 characters (#1763)
      const eff = effective(change, base)
      const asLine =
        eff.permissions === 'restricted' && eff.allowed_tools.length
          ? `As: ${full ? permissionWords(eff.permissions, eff.allowed_tools, Infinity) : boundedWords(permissionWords, eff.permissions, eff.allowed_tools)}`
          : null
      const head = [timesLine(change, base), asLine, ...settingsLines(change.draft, opts.chronosMemory)]
        .filter((l) => l !== null)
        .join('\n')
      const meta = metaSection(change, base)
      return `${head}\n\n${meta ? `${meta}\n\n` : ''}Prompt:\n${change.draft.prompt}`
    }
    case 'update': {
      const parts: string[] = []
      const lines = changeLines(change, base, opts, preview, full)
      const tl = change.set.when === undefined ? timesLine(change, base) : null // a moved schedule has it in its own row
      if (tl) lines.unshift(tl)
      if (lines.length) parts.push(lines.join('\n'))
      const pointer = full ? null : toolsPointerLine(change, approved, base)
      if (pointer) parts.push(pointer)
      const meta = metaSection(change, base)
      if (meta) parts.push(meta)
      if (change.set.prompt !== undefined) {
        parts.push(...cutNotes(base, { prompt: true, guard: false }))
        const d = base ? lineDiff(base.prompt, change.set.prompt) : ''
        parts.push(d ? `Prompt:\n${d}` : base ? 'Prompt: unchanged' : `Prompt:\n${change.set.prompt}`)
      }
      return parts.join('\n\n') || 'No visible change.'
    }
    case 'delete': {
      const head = ['Deletes this job. Its run history stays on the Mac.', timesLine(change, base)].filter(
        (l) => l !== null,
      )
      const meta = metaSection(change, base)
      return `${head.join('\n')}${meta ? `\n\n${meta}` : ''}${base ? `\n\n${[...cutNotes(base, { prompt: true, guard: false }), guardAndJob(null, base.prompt)].join('\n\n')}` : ''}`
    }
    case 'adopt': {
      if (!base) return 'Never approved.'
      const cur = base.schedule
      // Adopt approves everything content_hash covers (kind, command, permissions, tools, model, runner), not just text
      const settings = ADOPT_FIELDS.filter((k) => k !== 'allowed_tools') // the As row shows permissions and tools
      const now = settings.map((k) => `${FIELD_LABEL[k]}: ${fieldWords(k, cur, full)}`)
      if (toolListCut(cur) && approved?.tools === undefined) now.push(TOOL_CUT_LINE) // (the approved-tools diff says it itself)
      const triggers = triggerLines(triggersOf(base), cur.runner, cur.kind)
      now.push(...triggers)
      const tl = timesLine(change, base)
      if (tl) now.push(tl)
      const meta = metaSection(change, base, approved)
      if (meta) now.push('', meta)
      if (cur.kind === 'command') now.push(COMMAND_LINE)
      if (!approved)
        return `Never approved. This is what's on disk now, and what approving makes runnable:\n\n${now.join('\n')}\n\n${[...cutNotes(base, { prompt: true, guard: true }), guardAndJob(base.guard, base.prompt, baseCuts(base).guard)].join('\n\n')}`
      const parts: string[] = ['Changed outside the app. Approved → what is on disk now.']
      const removed = lastTriggerRemovedLine(cur, approved)
      if (removed) parts.push(removed)
      if (approved.fields) {
        const was = { ...cur, ...approved.fields } as ScheduleT
        const moved = settings
          .filter((k) => fieldWords(k, was) !== fieldWords(k, cur))
          .map((k) => {
            if (k !== 'permissions') return `${FIELD_LABEL[k]}: ${fieldWords(k, was)} → ${fieldWords(k, cur)}`
            const pair = asPair(was, cur, full)
            return `${FIELD_LABEL[k]}: ${pair.before} → ${pair.after}`
          })
        if (approved.fields.command !== undefined && cur.kind === 'command')
          moved.push('Command: changed at the Mac (not shown here; review it at the Mac first)')
        parts.push(moved.length ? `Settings:\n${moved.join('\n')}` : 'Settings: unchanged')
        if (toolListCut(cur)) parts.push(TOOL_CUT_LINE)
        // triggers, times and meta are approved too, and the scheduler records no approved copy of them: show what is on disk
        if (triggers.length) parts.push(triggers.join('\n'))
        if (tl) parts.push(tl)
        if (meta) parts.push(meta)
      } else if (approved.tools) {
        // the approved tools and mode are on record: a diff. The other settings still are not, so list what is on disk
        parts.push(toolsDiff(approved.tools, cur, full).text)
        const rest = settings
          .filter((k) => k !== 'permissions')
          .map((k) => `${FIELD_LABEL[k]}: ${fieldWords(k, cur, full)}`)
        rest.push(...triggers)
        if (tl) rest.push(tl)
        if (cur.kind === 'command') rest.push(COMMAND_LINE)
        parts.push(
          `Other settings approved with it (the scheduler doesn't record their approved values, so check them):\n${rest.join('\n')}`,
        )
        if (meta) parts.push(meta)
      } else {
        if (cur.permissions === 'restricted') parts.push(TOOLS_UNKNOWN_WORDS)
        parts.push(
          `Settings approved with it (the scheduler doesn't record their approved values, so check them):\n${now.join('\n')}`,
        )
      }
      // the guard and prompt diff come after the (bounded) tool rows, settings and meta, so a long tool list can never push them below the cut (#1763)
      const pointer = full ? null : toolsPointerLine(change, approved, base)
      if (pointer) parts.push(pointer)
      const text: string[] = cutNotes(base, { prompt: true, guard: true })
      const g = guardPart(approved.guard, base)
      if (g) text.push(g)
      if (cur.kind !== 'command') {
        const p = lineDiff(approved.prompt, base.prompt)
        text.push(p ? `Prompt:\n${p}` : 'Prompt: unchanged')
      }
      // after the header, tools, the other settings rows and meta (the heartbeat argv is approved with the job, so it stays above the cut)
      parts.push(...text)
      return parts.join('\n\n')
    }
  }
}

const LABELS = {
  create: { title: 'New scheduled job', primary: 'Create job', kill: 'Kill new job' },
  update: { title: 'Change scheduled job', primary: 'Save change', kill: 'Kill change' },
  delete: { title: 'Delete scheduled job', primary: 'Delete job', kill: 'Keep the job' },
  adopt: { title: 'Review outside change', primary: 'Approve as it is', kill: 'Keep it on hold' },
} as const

const REMINDER_LABELS = { ...LABELS.create, primary: 'Save reminder', kill: 'No thanks' } as const

const SESSION_RUNS_IN = "This thread's own session (wakes it if parked), or Main if that session can't take it"
const SESSION_VERB = { create: 'schedule', update: 'change', delete: 'delete', adopt: 'review' } as const

/** The first line of what the job does, for the "Does" row of a thread session's card. */
function doesLine(change: ScheduleChangeT, base: ScheduleCardBase | null): string {
  const text =
    change.op === 'create'
      ? change.draft.prompt
      : change.op === 'update'
        ? (change.set.prompt ?? base?.prompt ?? '')
        : (base?.prompt ?? '')
  const line =
    text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l) ?? ''
  const cut = line.length > 200 ? `${clipUnits(line, 199)}…` : line
  if (change.op === 'delete') return clipUnits(`Stops running${cut ? `: ${cut}` : ''}`, 500)
  return cut || 'Runs the job as it stands'
}

export function composeScheduleCard(
  change: ScheduleChangeT,
  preview: SchedulePreviewT,
  approved: ScheduleApproved | null,
  opts: ComposeScheduleCardOpts,
): CardT {
  // F4: the card shows `opts.base`; it must bind that exact revision, or what's approved isn't what's shown
  if (change.op !== 'create') {
    const b = opts.base
    if (!b || b.schedule.id !== change.id)
      throw new ScheduleCardBindingError(`a ${change.op} card needs the current job ${change.id} as its base`)
    if ((change.op === 'update' || change.op === 'delete') && b.schedule.etag !== change.base_etag)
      throw new ScheduleCardBindingError('base_etag is not the revision the card shows; re-read the job')
    if (change.op === 'adopt' && b.schedule.content_hash !== change.content_hash)
      throw new ScheduleCardBindingError('content_hash is not the on-disk version the card shows; re-read the job')
  }
  const eff = effective(change, opts.base)
  const labels = opts.reminder && change.op === 'create' ? REMINDER_LABELS : LABELS[change.op]
  const ownRisk = scheduleCardRisk(change, opts.base, opts.now)
  const payload: ScheduleCardPayloadT = {
    schema: SCHEDULE_CARD_SCHEMA,
    change,
    expected_etag: opts.expectedEtag,
    proposed_by: opts.proposedBy,
    client_ref: opts.clientRef,
    preview,
    own_risk: ownRisk,
  }
  const session = opts.sessionName
  const runs = runsWithTriggers(
    preview.when_text,
    whenOf(change, opts.base),
    triggersOf(opts.base),
    eff.runner,
    opts.base?.schedule.kind,
  )
  const destination = session
    ? [
        // the claim is only made for a job that runs in a session; any other runner says what it really is
        { label: 'Runs in', value: runsInSession(eff) ? SESSION_RUNS_IN : runnerWords(eff.runner) },
        { label: 'When', value: runs },
        { label: 'Does', value: doesLine(change, opts.base) },
        { label: 'As', value: permissionWords(eff.permissions, eff.allowed_tools) },
        { label: 'Posts to', value: clipUnits(opts.threadName(eff.thread_id), 500) },
        { label: 'Proposed by', value: clipUnits(`${session}'s session`, 500) },
      ]
    : [
        { label: 'Runs', value: runs },
        { label: 'Next', value: preview.next_runs[0] ?? 'Not scheduled' },
        { label: 'As', value: permissionWords(eff.permissions, eff.allowed_tools) },
        { label: 'Where', value: runnerWords(eff.runner) },
        { label: 'Posts to', value: clipUnits(opts.threadName(eff.thread_id), 500) },
        { label: 'Proposed by', value: proposedByWords(change.op, opts) },
      ]
  // the scheduler still words such a job "On events only", and no event is left
  const disk = change.op === 'adopt' ? opts.base?.schedule : undefined
  if (disk?.when.type === 'events' && !eventsNeverStart(disk) && lastTriggerRemovedLine(disk, approved))
    for (const d of destination)
      if (d.label === 'Runs' || d.label === 'When')
        d.value = `${preview.when_text}, but it has no event triggers: ${NOTHING_STARTS_IT}`
  const fullBody = body(change, preview, approved, opts, true)
  const shownBody = body(change, preview, approved, opts, false)
  // F8: when the body is cut, the full new text still travels in the bound card (a read-only field = "Details")
  const newText = change.op === 'update' ? change.set.prompt : change.op === 'create' ? change.draft.prompt : undefined
  const cut = utf8(shownBody) > SCHEDULE_CARD_BODY_MAX_BYTES - CUT_LINE_ROOM
  const overflowPrompt =
    newText !== undefined && (cut || utf8(fullBody) > SCHEDULE_CARD_BODY_MAX_BYTES) ? newText : null
  const created = Date.parse(opts.now)
  const newPromptFields: CardT['fields'] = overflowPrompt
    ? [{ key: 'new_prompt', label: 'New prompt (full text)', value: overflowPrompt, editable: false, multiline: true }]
    : []
  const marker = (parts: string[]) =>
    parts.length
      ? `${SCHEDULE_CARD_TRUNCATED} (the end of ${parts.join(' and ')} is only on the Mac)`
      : SCHEDULE_CARD_TRUNCATED
  // a part too long even for Details says so in the marker, so "full text below" is never untrue
  const bodyFor = (parts: string[]) =>
    capBody(
      !cut && parts.length ? `${shownBody}\n\n(the end of ${parts.join(' and ')} is only on the Mac)` : shownBody,
      cut ? SCHEDULE_CARD_BODY_MAX_BYTES - CUT_LINE_ROOM : SCHEDULE_CARD_BODY_MAX_BYTES,
      marker(parts),
    )
  const card: CardT = {
    id: opts.cardId,
    thread_id: opts.threadId,
    kind: 'schedule',
    title: clipUnits(
      session ? `${session}'s session wants to ${SESSION_VERB[change.op]} ${eff.name}` : `${labels.title}: ${eff.name}`,
      120,
    ),
    destination,
    body: bodyFor(['Tool lists (full)', 'Standing rules (full)', 'Prompt changes (full)']), // the longest marker, for sizing
    body_format: 'plain',
    fields: newPromptFields,
    attachments: [],
    primary_label: session ? 'Approve' : labels.primary,
    kill_label: session ? 'Not now' : labels.kill,
    allow_edit: false,
    allow_revise: true,
    risk: riskForTrust(opts.trust === true, 'schedule', ownRisk),
    origin: opts.origin,
    payload,
    payload_hash: '',
    state: 'pending',
    created_at: new Date(created).toISOString(),
    expires_at: new Date(created + EXPIRY_S[opts.origin] * 1000).toISOString(),
  }
  // Details fields share one budget in JSON-encoded UTF-8 bytes (a Chinese character is 3, a control character 6): what the
  // frame limit leaves after everything else on the card, and at most DETAILS_JSON_BYTES_MAX with the new-prompt field (#1763)
  const otherBytes = utf8(JSON.stringify(card)) - utf8(JSON.stringify(newPromptFields))
  const newPromptBytes = utf8(JSON.stringify(newPromptFields))
  const budgetBytes = Math.max(
    0,
    Math.min(
      DETAILS_JSON_BYTES_MAX - newPromptBytes,
      MAX_FRAME_BYTES - FRAME_MARGIN_BYTES - otherBytes - newPromptBytes,
    ),
  )
  const guard =
    change.op === 'adopt' && approved && opts.base ? guardChanges(approved.guard, opts.base) : { diff: '', left: null }
  const guardBounded = guard.left?.bounded === true
  // whenever the shown body left something out (a bounded tool row or a cut), the whole text is in read-only Details fields
  const { fields: details, cutParts } =
    shownBody !== fullBody ||
    cut ||
    guardBounded ||
    (change.op === 'adopt' && opts.base !== null && toolListCut(opts.base.schedule))
      ? detailFields(change, approved, opts, cut, {
          words: permissionWords,
          diff: lineDiff,
          // a body that is not cut has the whole diff already. Else what is on disk now comes first: if the field cannot hold it
          // all, the end of the approved rules is what is cut
          guardText: [cut ? guard.diff : '', guard.left?.whole].filter(Boolean).join('\n\n'),
          guardBounded,
          toolsBounded: shownBody !== fullBody,
          toolsPointer: toolsPointerLine(change, approved, opts.base) !== null,
          metaText: metaSection(change, opts.base, approved),
          triggersText:
            change.op === 'adopt'
              ? triggerLines(triggersOf(opts.base), eff.runner, opts.base?.schedule.kind).join('\n')
              : '',
          budget: { bytes: budgetBytes, slots: 12 - newPromptFields.length },
        })
      : { fields: [], cutParts: [] }
  card.body = bodyFor(cutParts)
  card.fields = [...newPromptFields, ...details]
  if (opts.reason) card.summary = clipUnits(opts.reason, 280)
  if (eff.permissions === 'full' && change.op !== 'delete') card.warning = SCHEDULE_FULL_WARNING
  else if (change.op === 'adopt' && approved?.tools && !approved.fields && opts.base) {
    if (toolsDiff(approved.tools, opts.base.schedule).widened) card.warning = WIDENED_WARNING
  } else if (change.op === 'adopt' && approved && !approved.tools && !approved.fields && opts.base) {
    const cur = opts.base.schedule
    if (cur.permissions === 'command' || (cur.permissions === 'restricted' && toolsCanAct(cur.allowed_tools)))
      card.warning = TOOLS_UNKNOWN_WARNING
  }
  if (opts.supersedes) card.supersedes = opts.supersedes
  card.payload_hash = payloadHash(bindingFrom(card))
  return card
}
