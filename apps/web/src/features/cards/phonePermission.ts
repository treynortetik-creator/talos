// The words of a permission card on a phone, taken from the real call only. Nothing here changes what is signed.
import {
  alwaysToolRuleWords,
  type CardT,
  explainShown,
  PERMISSION_DEFAULT_NO_WARNING,
  permissionCardAllowsPrimary,
  permissionHiddenReasons,
  permissionRequestOf,
  permissionVisibleText,
  type SessionRuleT,
} from '@talos-app/protocol'
import { hasDuplicateJsonKey } from './jsonDupKeys.ts'
import { isAltered } from './logic.ts'
import { talosToolWordsOf } from './talosToolWords.ts'
import { revealHidden } from './util.ts'

const FILE_TOOLS: ReadonlySet<string> = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
/** The longest first sentence of an explanation that is used as the title. */
const TITLE_SENTENCE_MAX = 80

/** A title that claims nothing about the call but its tool. The tool's name comes from the call, or from the title Talos composed. */
export function generalTitle(card: CardT): string {
  const tool = permissionRequestOf(card)?.tool_name ?? /^Allow ([\w.-]+)\?$/.exec(card.title)?.[1]
  if (!tool) return 'Allow this call?'
  if (tool === 'Bash') return 'Run a command?'
  return FILE_TOOLS.has(tool) ? 'Change a file?' : `Use ${tool}?`
}

// A plan can carry extra tool arguments. Keep their bound preview on the card too.
export function proposedPlan(card: CardT): { text: string; hasOtherInputs: boolean } | undefined {
  if (permissionRequestOf(card)?.tool_name !== 'ExitPlanMode') return
  try {
    const input = JSON.parse(card.body ?? '')
    if (input && typeof input.plan === 'string' && input.plan.trim())
      return { text: input.plan, hasOtherInputs: Object.keys(input).length > 1 }
  } catch {
    // A shortened preview stays in its original form.
  }
  return undefined
}

/** The card warns that the call may not be what was asked for. `now` is on the relay's clock. */
export function explainMismatch(card: CardT, now: number): boolean {
  const shown = explainShown(card.explain, card.created_at, now)
  return (
    card.default_no === true ||
    card.warning === PERMISSION_DEFAULT_NO_WARNING || // a card from an older bridge carries the note but not the field
    (shown.kind === 'ready' && shown.explain.mismatch)
  )
}

/**
 * Talos's explanation as the title of a permission card on a phone, or null. Only from words Talos wrote from the real call,
 * never the agent's, and only when the card carries all of the call.
 */
export function explainedTitle(card: CardT, phoneWidth: boolean, now: number): { title: string; rest: string } | null {
  const request = permissionRequestOf(card)
  if (!phoneWidth || !request || request.tool_name === 'ExitPlanMode') return null
  if (!permissionCardAllowsPrimary(card) || permissionHiddenReasons(request).length > 0) return null
  if (talosToolWordsOf(card) || explainMismatch(card, now)) return null
  const shown = explainShown(card.explain, card.created_at, now)
  return shown.kind === 'ready' ? explanationTitle(shown.explain.sentence) : null
}

/**
 * The title a card shows, for the card itself and for any line that names it. `phoneWidth` is `usePhoneCard()`. An altered
 * card keeps its own title: nothing is read out of what it carries.
 */
export function cardShownTitle(card: CardT, phoneWidth: boolean, now: number): string {
  if (isAltered(card)) return card.title
  // a decided card is one folded line
  if (card.state !== 'pending') return talosToolWordsOf(card)?.title ?? card.title
  if (card.kind !== 'permission') return card.title
  if (permissionCardAllowsPrimary(card)) {
    if (proposedPlan(card)) return 'Review the plan'
    const words = talosToolWordsOf(card)
    if (words) return words.title
  }
  if (!phoneWidth || permissionRequestOf(card)?.tool_name === 'ExitPlanMode') return card.title
  return explainedTitle(card, phoneWidth, now)?.title ?? generalTitle(card)
}

// How the bridge's sentence starts when the explainer failed (explainToCard in apps/bridge/src/permission/explainer.ts).
// It says nothing about the call, so it is never a title.
const BRIDGE_NO_EXPLANATION = 'Talos could not get a plain explanation'

/** Talos's explanation as a title and the rest of it, or null when its first sentence is too long for a title. Nothing is dropped. */
export function explanationTitle(sentence: string): { title: string; rest: string } | null {
  const text = sentence.trim()
  if (text.startsWith(BRIDGE_NO_EXPLANATION)) return null
  const cut = /(?<=[.!?])\s+(?=\p{Lu})/u.exec(text)
  const title = cut ? text.slice(0, cut.index) : text
  if (!title || [...title].length > TITLE_SENTENCE_MAX) return null
  return { title, rest: cut ? text.slice(cut.index + cut[0].length) : '' }
}

/** The input of a Bash call that reads one way only (a plain object, no doubled key) and has a command; else null. */
function bashInput(card: CardT): (Record<string, unknown> & { command: string }) | null {
  const r = permissionRequestOf(card)
  if (r?.tool_name !== 'Bash') return null
  try {
    const v = JSON.parse(r.input_preview) as Record<string, unknown> | null
    if (!v || typeof v !== 'object' || Array.isArray(v) || hasDuplicateJsonKey(r.input_preview)) return null
    return typeof v.command === 'string' ? (v as Record<string, unknown> & { command: string }) : null
  } catch {
    return null
  }
}

// both sets of marks: the card's own, and whatever else the app shows as hidden
const marks = (text: string): string => revealHidden(permissionVisibleText(text))

const DESCRIPTION_MAX = 160
// every double quote mark that could be taken for the end of the quote around the agent's words
const QUOTES = /[“”„‟«»❝❞〝〞〟＂]/g

/** A line for one of the keys a command may carry beside it, or null for any other key or value: then the raw call is shown. */
function commandNote(key: string, value: unknown): string | null {
  if (key === 'description' && typeof value === 'string') {
    // quoted and cut like the call on a computer, so it can't pass for Talos's words; the whole of it is behind Details
    const chars = [...marks(value).replace(QUOTES, '"')]
    return `The agent says: “${chars.slice(0, DESCRIPTION_MAX).join('')}${chars.length > DESCRIPTION_MAX ? '…' : ''}”`
  }
  if (key === 'timeout' && Number.isSafeInteger(value) && (value as number) >= 0) {
    const ms = value as number
    return `Time limit: ${ms % 1000 === 0 ? `${ms / 1000} seconds` : `${ms} ms`}`
  }
  if (key === 'run_in_background' && typeof value === 'boolean')
    return value ? 'Runs in the background' : 'Does not run in the background'
  return null
}

export type ShownCommand = {
  /** What the box shows: hidden characters as marks, a real line break after each line-break mark, cut at `max`. */
  text: string
  /** The whole command when `text` is cut, for the "Ends with" line; else null. */
  cut: string | null
  notes: string[]
}

/**
 * The command to show in place of the raw call, only when the call is a command and at most the keys commandNote reads, with
 * nothing of it left out of the card. Anything else keeps the raw call.
 */
export function exactCommand(card: CardT, max: number): ShownCommand | null {
  const r = permissionRequestOf(card)
  const input = bashInput(card)
  if (!r || !input || permissionHiddenReasons(r).length > 0) return null
  if (card.body !== permissionVisibleText(r.input_preview)) return null
  const { command, ...rest } = input
  if (!command.trim()) return null
  const notes: string[] = []
  for (const [key, value] of Object.entries(rest)) {
    const note = commandNote(key, value)
    if (note === null) return null
    // the agent's words first: what Talos says stands nearest to the buttons
    if (key === 'description') notes.unshift(note)
    else notes.push(note)
  }
  const lines = command.split('\n')
  const marked = lines.map((l, i) => marks(i < lines.length - 1 ? `${l}\n` : l)).join('\n')
  const chars = [...marked]
  return chars.length > max
    ? { text: `${chars.slice(0, max).join('')}…`, cut: command, notes }
    : { text: marked, cut: null, notes }
}

// `rm` as the first word: the end, a space or a shell mark follows (or, in a call that does not parse, a quote or a cut)
const RM = /^\s*rm(?=$|[\s;&|<>()$])/
const RM_IN_TEXT = /"command"\s*:\s*"(?:\s|\\[nrt])*rm(?=$|[\s;&|<>()$"\\\u2026\u22ef])/

/**
 * True when the call is a command that starts with `rm`. Read from the call, never from the agent's words. A call that is cut,
 * not bound to the card or has a doubled key is searched as text, so the line errs on the side of showing.
 */
export function startsWithRm(card: CardT): boolean {
  const r = permissionRequestOf(card)
  const tool = r?.tool_name ?? /^Allow ([\w.-]+)\?$/.exec(card.title)?.[1]
  if (tool !== 'Bash') return false
  const input = bashInput(card)
  if (input) return RM.test(input.command)
  const text = r?.input_preview ?? card.body ?? ''
  return RM.test(text) || RM_IN_TEXT.test(text)
}

/**
 * What Always Allow covers, from the checked rules themselves and the protocol's own words for each: the words before the
 * command and the command, which is drawn in the code font. Null (no button) when a rule's words do not read as expected.
 */
export function coversParts(rules: readonly SessionRuleT[]): { lead: string; code: string }[] | null {
  const parts: { lead: string; code: string }[] = []
  for (const r of rules) {
    const words = alwaysToolRuleWords(r)
    const code = words.endsWith(`\`${r.content}\``) ? r.content : r.content.slice(0, -2)
    if (!words.endsWith(`\`${code}\``)) return null
    const head = words.slice(0, -(code.length + 2))
    const lead = head.startsWith('run any command ')
      ? `every command ${head.slice('run any command '.length)}`
      : head === 'run '
        ? 'the command '
        : head.startsWith('use ')
          ? `using ${head.slice('use '.length)}`
          : null
    if (lead === null) return null
    parts.push({ lead, code })
  }
  return parts.length > 0 ? parts : null
}
