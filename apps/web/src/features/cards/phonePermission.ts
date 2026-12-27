// The title of a permission card and what its Details show, taken from the real call only. Nothing here changes what is signed.
import {
  alwaysToolRuleWords,
  type CardT,
  EXPLAIN_FAILED_TEXT,
  explainShown,
  PERMISSION_DEFAULT_NO_WARNING,
  permissionCardAllowsPrimary,
  permissionHiddenReasons,
  permissionRequestOf,
  permissionVisibleText,
  QUOTES,
  type SessionRuleT,
} from '@talos-app/protocol'
import { callInput, plainTitle } from '@talos-app/protocol/plain-call'
import { faceWords, talosToolWordsOf } from '@talos-app/protocol/talos-tool-words'
import { isAltered } from './logic.ts'
import { revealHidden } from './util.ts'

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

const talosTitle = (card: CardT): string | undefined => {
  const words = talosToolWordsOf(card)
  return words && faceWords(words).title
}

/**
 * The title a card shows, for the card itself and for any line that names it. It is the same from the first moment to the answer.
 * An altered card keeps its own title: nothing is read out of what it carries.
 */
export function cardShownTitle(card: CardT): string {
  if (isAltered(card)) return card.title
  // a decided card is one folded line
  if (card.state !== 'pending')
    // it reads as it did while it was open
    return talosTitle(card) ?? (card.kind === 'permission' ? plainTitle(card) : card.title)
  if (card.kind !== 'permission') return card.title
  if (permissionCardAllowsPrimary(card)) {
    if (proposedPlan(card)) return 'Review the plan'
    const words = talosTitle(card)
    if (words) return words
  }
  return plainTitle(card)
}

// How the bridge's sentence starts when the explainer failed (explainToCard in apps/bridge/src/permission/explainer.ts).
const BRIDGE_NO_EXPLANATION = 'Talos could not get a plain explanation'
/** The bridge's own sentence for a call that nothing explained: it says nothing about the call. */
export const unexplained = (sentence: string): boolean => sentence.startsWith(BRIDGE_NO_EXPLANATION)

/** The same, word for word and with nothing that Talos did not see: no text of the model's can hide behind it. */
export const bridgesOwn = (sentence: string, finds: readonly string[] = []): boolean =>
  sentence === `${BRIDGE_NO_EXPLANATION}.` ||
  finds.some((f) => sentence === `${BRIDGE_NO_EXPLANATION}, but it sees that this ${f}.`)

/** The warning mark is Talos's: one typed in an explanation reads as its code. */
export const unsigned = (sentence: string): string => sentence.replace(/\u26a0\ufe0f?/g, '[U+26A0]')

/** The bridge's sentence as the card shows it. The stored words stay as they are, because older apps look for them. */
export const explanationShown = (sentence: string): string =>
  sentence.startsWith(`${BRIDGE_NO_EXPLANATION}.`)
    ? EXPLAIN_FAILED_TEXT + unsigned(sentence.slice(BRIDGE_NO_EXPLANATION.length + 1))
    : unsigned(sentence)

// both sets of marks: the card's own, and whatever else the app shows as hidden
const marks = (text: string): string => revealHidden(permissionVisibleText(text))

/** Code with its real line breaks and everything hidden as marks. */
export const shownCode = (text: string): string => text.split('\n').map(marks).join('\n')

/** The agent's own words, whole and in quotes, so they can't pass for Talos's. */
export const agentQuote = (text: string): string => `\u201c${marks(text).replace(QUOTES, '"')}\u201d`

/** A line for one of the keys a command may carry beside it, or null for any other key or value: then the raw call is shown. */
function commandNote(key: string, value: unknown): string | null {
  if (key === 'timeout' && Number.isSafeInteger(value) && (value as number) >= 0) {
    const ms = value as number
    return `Time limit: ${ms % 1000 === 0 ? `${ms / 1000} seconds` : `${ms} ms`}`
  }
  if (key === 'run_in_background' && typeof value === 'boolean')
    return value ? 'Runs in the background' : 'Does not run in the background'
  return null
}

export type ShownCommand = {
  /** The command as it is in the call. */
  raw: string
  /** The whole command: hidden characters as marks, a real line break after each line-break mark. */
  text: string
  /** What the agent wrote about it inside the call. */
  description: string | null
  notes: string[]
}

/**
 * The command to show in place of the raw call, only when the call is a command and at most the keys commandNote reads, with
 * nothing of it left out of the card. Anything else keeps the raw call.
 */
export function exactCommand(card: CardT): ShownCommand | null {
  const r = permissionRequestOf(card)
  if (r?.tool_name !== 'Bash' || permissionHiddenReasons(r).length > 0) return null
  if (card.body !== permissionVisibleText(r.input_preview)) return null
  const { command, description = null, ...rest } = callInput(r.input_preview) ?? {}
  if (typeof command !== 'string' || !command.trim()) return null
  if (description !== null && typeof description !== 'string') return null
  const notes: string[] = []
  for (const [key, value] of Object.entries(rest)) {
    const note = commandNote(key, value)
    if (note === null) return null
    notes.push(note)
  }
  const lines = command.split('\n')
  const text = lines.map((l, i) => marks(i < lines.length - 1 ? `${l}\n` : l)).join('\n')
  return { raw: command, text, description, notes }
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
      ? `every later command ${head.slice('run any command '.length)}`
      : head === 'run '
        ? 'every later run of '
        : head.startsWith('use ')
          ? `every later use of ${head.slice('use '.length)}`
          : null
    if (lead === null) return null
    parts.push({ lead, code })
  }
  return parts.length > 0 ? parts : null
}

/** What Always Allow covers, without the command: the exact rule stands in Details. True of every rule Claude Code can offer. */
export function coversWords(rules: readonly SessionRuleT[], command: string | null): string {
  if (rules.some((r) => r.tool !== 'Bash')) return 'similar requests from now on, even bigger ones'
  return rules.length === 1 && rules[0]?.content === command && !/[*?]/.test(command)
    ? 'this exact command from now on'
    : 'similar commands from now on, even bigger ones'
}
