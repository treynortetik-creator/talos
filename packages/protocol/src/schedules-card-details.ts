// The part of a schedule card that keeps a long tool list from pushing the prompt or guard diff past the body cap (#1763):
// a bounded "As" row for the body, and the read-only Details fields that hold the whole text. Pure, like schedules-card.ts.
// (Type-only imports from schedules-card.ts: the words and the diff come in as arguments, so the two files never import each other.)
import type { CardT } from './models.ts'
import { DISPLAY_LIMITS, type ScheduleChangeT, type ScheduleT } from './schedules.ts'
import type { ComposeScheduleCardOpts, ScheduleApproved } from './schedules-card.ts'
import { clipUnits } from './untrusted.ts'

/**
 * Tools a restricted job may hold that only read (#1761). The list is an allow-list: any other tool (Bash, Edit, Write, an MCP
 * service, Task, WebFetch...) can do more than read, so the card says so first. Compared by base name (before "("), any case.
 */
const READ_ONLY_TOOLS = new Set(['read', 'grep', 'glob', 'ls', 'websearch', 'todowrite'])
export const CAN_ACT_WORDS = 'Can do more than read (run commands, change files or use connected services).'
const toolBase = (t: string) => (t.trim().split('(')[0] ?? '').trim().toLowerCase()
/** True when any of a restricted job's tools can do more than read. */
export function toolsCanAct(tools: readonly string[]): boolean {
  return tools.some((t) => !READ_ONLY_TOOLS.has(toolBase(t)))
}

/** A tool-list row longer than this is shown as added/removed tools only (#1763); the whole lists are in the fields below. */
export const TOOL_ROW_MAX = 1000
export const TOOL_DIFF_MAX = 1500
/** A list of tools that can act is shown to at most this many UTF-8 bytes (tool names may be 3 bytes a character): the rest is in the fields below. */
export const ACTING_BYTES_MAX = 4096
const utf8Len = (s: string) => new TextEncoder().encode(s).length
/** "a, b" holding as many whole tools as fit in `maxBytes`, then "and N more tools that can act (full list below)". Never clips a tool name. */
export function actingList(tools: string[], maxBytes = ACTING_BYTES_MAX): string {
  let used = 0
  const shown: string[] = []
  for (const t of tools) {
    const next = used + utf8Len(t) + 2
    if (shown.length > 0 && next > maxBytes) break
    if (shown.length === 0 && utf8Len(t) > maxBytes) break
    shown.push(t)
    used = next
  }
  const rest = tools.length - shown.length
  if (rest === 0) return shown.join(', ')
  const more = `and ${rest} more tool${rest === 1 ? '' : 's'} that can act (full list below)`
  return shown.length ? `${shown.join(', ')}, ${more}` : more
}
export const toolWord = (n: number) => `${n} tool${n === 1 ? '' : 's'}`

export type PermissionWords = (p: ScheduleT['permissions'], tools: readonly string[], max?: number) => string

const canAct1 = (t: string) => toolsCanAct([t])
/** Read-only tools after this many UTF-8 bytes are left to Details (tool names may be 3 bytes a character). */
const QUIET_BYTES_MAX = 1536

/**
 * A tool list for a card body. Whole, in the agent's order, when it fits. Otherwise the tools that can act come first (whole,
 * up to ACTING_BYTES_MAX bytes), then the read-only ones clipped to `max` characters, and the notice ends "(full list
 * Details)". When the tools that can act do not all fit, the notice says so and no read-only tool is shown (#1763).
 */
export function boundedTools(tools: readonly string[], max = TOOL_ROW_MAX): string {
  const all = tools.join(', ')
  if (all.length <= max && utf8Len(all) <= ACTING_BYTES_MAX) return all
  const acting = tools.filter(canAct1)
  const quiet = tools.filter((t) => !canAct1(t))
  const shown: string[] = []
  let used = 0
  for (const t of acting) {
    const next = used + utf8Len(t) + 2
    if (next > ACTING_BYTES_MAX && shown.length > 0) break
    shown.push(t)
    used = next
  }
  const actingLeft = acting.length - shown.length
  if (actingLeft > 0) {
    const more = `and ${actingLeft} more tool${actingLeft === 1 ? '' : 's'} that can act (full list below)`
    return shown.length ? `${shown.join(', ')}, ${more}` : more
  }
  let chars = shown.join(', ').length
  let bytes = 0
  let n = 0
  for (const t of quiet) {
    const c = chars + t.length + 2
    const b = bytes + utf8Len(t) + 2
    if (c > max || b > QUIET_BYTES_MAX) break
    shown.push(t)
    chars = c
    bytes = b
    n++
  }
  const hidden = quiet.length - n
  if (hidden === 0) return shown.join(', ') // cannot happen when the whole list did not fit, kept for safety
  return `${shown.length ? `${shown.join(', ')} ` : ''}… ${hidden} more (full list below)`
}

/** The "As" words of a body row: like `words` with an unbounded list, but the list is bounded and can-act tools come first. */
export function boundedWords(
  words: PermissionWords,
  p: ScheduleT['permissions'],
  tools: readonly string[],
  max = TOOL_ROW_MAX,
): string {
  if (p !== 'restricted' || tools.length === 0) return words(p, tools, Infinity)
  return `${toolsCanAct(tools) ? `${CAN_ACT_WORDS} ` : ''}Only these tools: ${boundedTools(tools, max)}`
}

/**
 * The before → after of a job's "As" row. Whole lists when they fit (or when `full`); a long restricted-to-restricted pair
 * becomes the added and removed tools only, so the prompt and guard diff are never pushed past the body cap (#1763).
 */
export function asPair(
  was: { permissions: ScheduleT['permissions']; allowed_tools: string[] } | undefined,
  now: { permissions: ScheduleT['permissions']; allowed_tools: string[] },
  full: boolean,
  words: PermissionWords,
): { before: string | undefined; after: string } {
  const before = was ? words(was.permissions, was.allowed_tools, Infinity) : undefined
  const after = words(now.permissions, now.allowed_tools, Infinity)
  const fits = after.length <= TOOL_ROW_MAX && (before === undefined || before.length + after.length <= TOOL_ROW_MAX)
  if (full || fits) return { before, after }
  if (was?.permissions !== 'restricted' || now.permissions !== 'restricted') {
    return {
      before: was ? boundedWords(words, was.permissions, was.allowed_tools) : undefined,
      after: boundedWords(words, now.permissions, now.allowed_tools),
    }
  }
  const added = [...new Set(now.allowed_tools)].filter((t) => !was.allowed_tools.includes(t))
  const removed = [...new Set(was.allowed_tools)].filter((t) => !now.allowed_tools.includes(t))
  // a tool that can act is what widens a job: listed whole and first, never clipped, with the warning (like permissionWords)
  const acting = added.filter(canAct1)
  const quiet = added.filter((t) => !canAct1(t))
  const bits = [
    acting.length ? `${CAN_ACT_WORDS} added ${actingList(acting)}` : '',
    quiet.length ? `added ${boundedTools(quiet, TOOL_DIFF_MAX)}` : '',
    removed.length ? `removed ${boundedTools(removed, TOOL_DIFF_MAX)}` : '',
  ].filter(Boolean)
  const warn = (tools: string[]) => (toolsCanAct(tools) ? `${CAN_ACT_WORDS} ` : '')
  return {
    before: `${warn(was.allowed_tools)}Only these tools: ${toolWord(was.allowed_tools.length)}`,
    after: `${warn(now.allowed_tools)}${toolWord(now.allowed_tools.length)}${bits.length ? `; ${bits.join('; ')}` : ' (same tools)'} (full list below)`,
  }
}

/** A tool list for Details: one tool a line, so it splits between tools, never inside one (#1763). */
function toolLines(label: string, p: ScheduleT['permissions'], tools: string[], words: PermissionWords): string {
  if (p !== 'restricted') return `${label}: ${words(p, tools, Infinity)}`
  return `${label}: Only these tools (${toolWord(tools.length)})${toolsCanAct(tools) ? ` ${CAN_ACT_WORDS}` : ''}${[...tools.filter(canAct1), ...tools.filter((t) => !canAct1(t))].map((t) => `\n  ${t}`).join('')}`
}

/** `text` split at line breaks into pieces of at most `max` UTF-16 units (a longer line is split, never inside a surrogate pair). */
export function chunkLines(text: string, max: number): string[] {
  const out: string[] = []
  let cur = ''
  for (const line of text.split('\n')) {
    const rows: string[] = []
    let rest = line
    while (rest.length > max) {
      const piece = clipUnits(rest, max - 1) || rest.slice(0, 2)
      rows.push(piece)
      rest = rest.slice(piece.length)
    }
    rows.push(rest)
    for (const row of rows) {
      if (cur && cur.length + row.length + 1 > max) {
        out.push(cur)
        cur = row
      } else cur = cur ? `${cur}\n${row}` : row
    }
  }
  if (cur) out.push(cur)
  return out
}

/** Chronos sends a detail's prompt up to 64 KiB and its guard up to 16 KiB, then trims it. */
export const PROMPT_LIMIT_BYTES = 64 * 1024
export const GUARD_LIMIT_BYTES = 16 * 1024
/**
 * Whether the base's prompt or guard was cut before it reached the card (#1763). Both carry Chronos's own flag; an older
 * Chronos sends none for the guard, so one that fills its limit (a cut can drop up to 3 bytes of a character) is then treated as
 * possibly cut (#2140).
 */
export function baseCuts(
  base:
    | { prompt_truncated?: boolean | undefined; guard: string | null; guard_truncated?: boolean | undefined }
    | null
    | undefined,
): {
  prompt: boolean
  guard: boolean
} {
  return {
    prompt: base?.prompt_truncated === true,
    guard: base?.guard != null && (base.guard_truncated ?? utf8Len(base.guard) >= GUARD_LIMIT_BYTES - 3),
  }
}
export const PROMPT_CUT_NOTE =
  'The prompt is longer than 64 KiB: only its first 64 KiB reach this card, so the end is not shown. Read the end of it at the Mac before approving.'
/** The guard was cut: Chronos said so (#2140). */
export const GUARD_CUT_NOTE =
  'The standing rules are longer than 16 KiB: at most their first 16 KiB reach this card, so the end is not shown. Approving covers all of them. Read the end of them at the Mac before approving.'
/** The guard fills the limit and an older Chronos does not say whether it was cut. */
export const GUARD_MAYBE_CUT_NOTE =
  'The standing rules are 16 KiB or longer: only the first 16 KiB reach this card, so the end may not be shown. Read the end of them at the Mac before approving.'

const LEFT_RULES_HEAD = 'Approved rules not matched in the first 16 KiB (removed, moved, or past the cut):'
/** The body's list of those rules is held to about this many UTF-8 bytes, and one rule to this many characters. */
const LEFT_RULES_BYTES_MAX = 2048
const LEFT_RULE_MAX = 400
/**
 * The approved rules a comparison with cut rules leaves out (#2140). Nothing on the card can tell a removed one from one past the
 * cut, so the owner sees their text: `short` for the body, `whole` for Details, `bounded` when the two differ. Null when there are none.
 */
export function leftRules(left: readonly string[]): { short: string; whole: string; bounded: boolean } | null {
  const rules = left.filter((l) => l.trim() !== '')
  if (rules.length === 0) return null
  const whole = [LEFT_RULES_HEAD, ...rules.map((l) => `  ${l}`)].join('\n')
  const shown: string[] = []
  let used = 0
  let clipped = false
  for (const l of rules) {
    const row = l.length > LEFT_RULE_MAX ? `  ${clipUnits(l, LEFT_RULE_MAX)}…` : `  ${l}`
    used += utf8Len(row) + 1
    if (used > LEFT_RULES_BYTES_MAX) break // the first always fits: a character is at most 3 bytes a unit
    shown.push(row)
    clipped ||= l.length > LEFT_RULE_MAX
  }
  const more = rules.length - shown.length
  if (more === 0 && !clipped) return { short: whole, whole, bounded: false }
  const note = more > 0 ? `… and ${more} more (full list below)` : '(full list below)'
  return { short: [LEFT_RULES_HEAD, ...shown, note].join('\n'), whole, bounded: true }
}

/** True when the app clipped this job's tool list on the way in (200 tools, 200 characters each): a tool past the cut is not on the card. */
export function toolListCut(s: { permissions: ScheduleT['permissions']; allowed_tools: readonly string[] }): boolean {
  return (
    s.permissions === 'restricted' &&
    (s.allowed_tools.length >= DISPLAY_LIMITS.allowed_tools ||
      s.allowed_tools.some((t) => t.length >= DISPLAY_LIMITS.tool))
  )
}
export const TOOL_CUT_LINE =
  'Tool list cut: only the first 200 tools (200 characters each) are shown. Tools past the cut are not on this card; check them at the Mac.'

/** The most fields a card may carry (the Card schema). */
export const CARD_FIELDS_MAX = 12
/** All Details fields together are held to this many JSON-encoded UTF-8 bytes, so the whole card passes the 256 KiB frame limit. */
export const DETAILS_JSON_BYTES_MAX = 180_000
/** Fields each part may use at most; the prompt gets whatever the others leave (1 + 4 + 2 + 5 = 12). */
const PART_FIELDS = { tools_full: 4, triggers_full: 1, meta_full: 2, guard_full: 2, prompt_full: 6 } as const
const CUT_NOTE = '… cut here: the rest is on the Mac'
const PIECE_CHARS = 19_000

/** UTF-8 bytes of `v` once JSON-encoded as a string value (quotes, newlines and control characters escape to 2-6 bytes). */
export const jsonBytes = (v: string): number => utf8Len(JSON.stringify(v)) - 2

/** The longest start of `text` (whole code points) whose JSON-encoded size is at most `room` bytes. */
function fitJson(text: string, room: number): string {
  let used = 0
  let out = ''
  for (const ch of text) {
    const b = jsonBytes(ch)
    if (used + b > room) break
    out += ch
    used += b
  }
  return out
}

/**
 * The text a bounded or cut body leaves out, one read-only field each (a field holds up to 20,000 characters): the whole
 * tool lists and, when the body itself was cut (`cut`), the whole guard and prompt diff, so "full text below" is true
 * (#1763). All fields share `budget.bytes` of JSON-encoded UTF-8, tools first (what can act), then the guard, then the
 * prompt. `cutParts` names a part that does not fit even so: its last field says where it stops, and the body marker names it.
 */
export function detailFields(
  change: ScheduleChangeT,
  approved: ScheduleApproved | null,
  opts: ComposeScheduleCardOpts,
  cut: boolean,
  deps: {
    words: PermissionWords
    diff: (before: string, after: string) => string
    /** The approved rules against the ones on disk, and in whole any approved rules that comparison leaves out. */
    guardText: string
    /** The body lists only some of the approved rules left out: the whole list goes below even when the body is not cut (#2140). */
    guardBounded: boolean
    toolsBounded: boolean
    /** The body points to the tool list below although no tool changed (the "As" row clips it). */
    toolsPointer?: boolean
    /** The Heartbeat rows and the whole meta, as the body shows them (null when the job has none). */
    metaText: string | null
    /** The job's event triggers as the body lists them ('' when it has none, or the card does not list them). */
    triggersText: string
    /** JSON bytes all Details fields may use together, and how many field slots are free. */
    budget: { bytes: number; slots: number }
  },
): { fields: CardT['fields']; cutParts: string[] } {
  const { words, diff, guardText, guardBounded, toolsBounded, toolsPointer, metaText, triggersText, budget } = deps
  const base = opts.base
  const cuts = baseCuts(base)
  const fields: CardT['fields'] = []
  const cutParts: string[] = []
  let left = budget.bytes
  const add = (key: keyof typeof PART_FIELDS, label: string, value: string) => {
    if (value === '') return
    const room = Math.min(PART_FIELDS[key], budget.slots - fields.length)
    const all = chunkLines(value, PIECE_CHARS)
    const taken: string[] = []
    let over = all.length > room
    for (const piece of all.slice(0, Math.max(room, 0))) {
      // what the field costs besides its text: its key, label (with the longest "(12/12, cut)") and flags
      const frame =
        utf8Len(
          JSON.stringify({
            key: `${key}_12`,
            label: `${label} (12/12, cut)`,
            value: '',
            editable: false,
            multiline: true,
          }),
        ) + 1
      const cost = jsonBytes(piece) + frame
      if (cost <= left) {
        taken.push(piece)
        left -= cost
        continue
      }
      const keep = fitJson(piece, left - frame - jsonBytes(CUT_NOTE) - 8)
      if (left - frame - jsonBytes(CUT_NOTE) - 8 > 0 && keep !== '') {
        taken.push(`${keep}\n${CUT_NOTE}`)
        left = 0
      }
      over = true
      break
    }
    if (over) {
      if (!cutParts.includes(label)) cutParts.push(label)
      if (taken.length === 0) return
      if (!taken[taken.length - 1]?.endsWith(CUT_NOTE)) {
        // cut between pieces: say so on the last one
        const last = taken[taken.length - 1] as string
        const trimmed = fitJson(last, PIECE_CHARS - CUT_NOTE.length - 2)
        taken[taken.length - 1] = `${trimmed}\n${CUT_NOTE}`
      }
    }
    taken.forEach((v, i) => {
      const last = i === taken.length - 1
      const n = taken.length > 1 || over ? ` (${i + 1}/${taken.length}${over && last ? ', cut' : ''})` : ''
      fields.push({
        key: i ? `${key}_${i + 1}` : key,
        label: `${label}${n}`,
        value: v,
        editable: false,
        multiline: true,
      })
    })
  }
  const now =
    change.op === 'update'
      ? {
          permissions: change.set.permissions ?? base?.schedule.permissions ?? 'full',
          allowed_tools: change.set.allowed_tools ?? base?.schedule.allowed_tools ?? [],
        }
      : change.op === 'create'
        ? { permissions: change.draft.permissions, allowed_tools: change.draft.allowed_tools }
        : base?.schedule
  const addAfterTools = () => {
    add('triggers_full', 'Event triggers', triggersText)
    // the Heartbeat rows and meta (a heartbeat's program is approved with the job) come ahead of the guard and prompt
    if (metaText) add('meta_full', 'Heartbeat and meta (full)', metaText)
  }
  if (change.op === 'create') {
    if (toolsBounded && now)
      add('tools_full', 'Tool lists (full)', toolLines('Tools', now.permissions, now.allowed_tools, words))
  } else if (change.op === 'adopt') {
    const was =
      approved?.fields !== undefined
        ? ({ ...base?.schedule, ...approved.fields } as ScheduleT)
        : approved?.tools
          ? approved.tools
          : undefined
    // what runs now comes first: if the lists do not all fit, the approved one is what is cut
    if (now) {
      const text = [
        toolLines('On disk now', now.permissions, now.allowed_tools, words),
        was ? toolLines('Approved', was.permissions, was.allowed_tools, words) : '',
      ]
        .filter(Boolean)
        .join('\n')
      // short lists shown whole in the body are not repeated in the fields below
      const clipped = toolListCut(now)
      if (toolsBounded || clipped || text.length > TOOL_ROW_MAX)
        add(
          'tools_full',
          clipped ? 'Tool lists (first 200)' : 'Tool lists (full)',
          clipped ? `${TOOL_CUT_LINE}\n${text}` : text,
        )
      if (clipped && !cutParts.includes('Tool lists (first 200)')) cutParts.push('Tool lists (first 200)')
    }
    if (cut) addAfterTools()
    const name = (l: string) => (cutParts.includes(l) ? undefined : cutParts.push(l))
    if (cuts.guard) name('Standing rules (first 16 KiB)')
    if (cuts.prompt && base?.schedule.kind !== 'command') name(`Prompt ${approved ? 'changes ' : ''}(first 64 KiB)`)
    if (base && (cut || guardBounded))
      add(
        'guard_full',
        cuts.guard ? 'Standing rules (first 16 KiB)' : 'Standing rules (full)',
        approved ? guardText : (base.guard ?? ''),
      )
    if (base && cut) {
      if (base.schedule.kind !== 'command') {
        const pl = cuts.prompt ? 'first 64 KiB' : 'full'
        if (!approved) add('prompt_full', `Prompt (${pl})`, base.prompt)
        else {
          const changes = diff(approved.prompt, base.prompt)
          const slots = Math.min(PART_FIELDS.prompt_full, budget.slots - fields.length)
          const fitsFields = chunkLines(changes, PIECE_CHARS).length <= slots
          const fitsBytes = jsonBytes(changes) + 600 * slots <= left
          // a diff that does not fit would list every removed line before any new one: the new prompt comes first then
          add(
            'prompt_full',
            `Prompt changes (${pl})`,
            fitsFields && fitsBytes
              ? changes
              : `New prompt, whole (the changes against the approved one are too long to show first):\n${base.prompt}\n\nChanges against the approved prompt:\n${changes}`,
          )
        }
      }
    }
  } else if (
    change.op === 'update' &&
    now &&
    (change.set.permissions !== undefined || change.set.allowed_tools !== undefined || toolsPointer === true)
  ) {
    const cur = base?.schedule
    const changed = change.set.permissions !== undefined || change.set.allowed_tools !== undefined
    add(
      'tools_full',
      'Tool lists (full)',
      [
        toolLines(changed ? 'After' : 'On disk now', now.permissions, now.allowed_tools, words),
        cur && changed ? toolLines('Before', cur.permissions, cur.allowed_tools, words) : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }
  if (change.op !== 'adopt' && cut) addAfterTools()
  // a delete card shows the prompt it ends: its whole text goes below too, with the same "first 64 KiB" label when it was cut
  if (change.op === 'delete' && cut && base)
    add('prompt_full', cuts.prompt ? 'Prompt (first 64 KiB)' : 'Prompt (full)', base.prompt)
  if (cuts.prompt && change.op !== 'adopt' && change.op !== 'create' && !cutParts.some((l) => l.startsWith('Prompt')))
    cutParts.push('Prompt (first 64 KiB)')
  return { fields, cutParts }
}
