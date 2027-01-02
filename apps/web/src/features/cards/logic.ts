// Pure card logic (spec 8.4). No React here, so the hash rules are unit-testable.
import {
  bindingFrom,
  CARD_KIND_TABLE,
  CARD_KINDS,
  type CardEditsT,
  type CardKind,
  type CardT,
  cardExpiryMs,
  dialogOf,
  type Host,
  isAgentCardKind,
  isBodyEditable,
  PERM_IN_CLAUDE,
  payloadHash,
  editedHash as protocolEditedHash,
  ScheduleCardPayload,
} from '@talos-app/protocol'
import { placeWords } from '../../lib/hostWords.ts'
import { formatClock } from './util.ts'

/** The hash of exactly what the card renders. `card.resolve` carries this and never `card.payload_hash`. */
export function renderedHash(card: CardT): string {
  return payloadHash(bindingFrom(card))
}

/** A pending card whose render no longer matches the hash the Mac signed is never approvable. */
export function isAltered(card: CardT): boolean {
  return card.state === 'pending' && renderedHash(card) !== card.payload_hash
}

/** Approving this card deletes a scheduled job. Colours only: a payload this build can't read keeps the ordinary look. */
export function isDeleteCard(card: Pick<CardT, 'kind' | 'payload'>): boolean {
  return card.kind === 'schedule' && ScheduleCardPayload.safeParse(card.payload).data?.change.op === 'delete'
}

/** Still waiting on the owner: pending, approvable and not past its expiry. The one rule behind every "Needs you" count. */
export function awaitsOwner(card: CardT, nowMs: number): boolean {
  return card.state === 'pending' && cardExpiryMs(card) > nowMs && !isAltered(card)
}

/**
 * True while the card still needs the owner: pending and not past its expiry. This is the only state a card is kept
 * at the bottom of its thread for. Altered (hash mismatch) cards count: they must stay visible, and are flagged.
 */
export function needsOwnerNow(card: CardT, nowMs: number): boolean {
  return card.state === 'pending' && cardExpiryMs(card) > nowMs
}

/**
 * When the card takes its place among the messages. The moment the owner acted on it when there is one (their tap is
 * the event they remember); otherwise when it was created.
 */
export function placedAt(card: CardT): string {
  return card.resolution?.at ?? card.created_at
}

/** An approved card waits this long for the agent's `card_result` before the card says no result has come. */
export const RESULT_OVERDUE_MS = 60 * 60 * 1000

/**
 * When the Mac took the decision (its own clock), for "how long has it been running" and "done today". `resolution.at` is
 * the owner's tap, which can be hours older when the Mac was asleep; an older Mac sends no `taken_at`, so fall back to it.
 */
export function takenAt(card: CardT): string | undefined {
  return card.resolution?.taken_at ?? card.resolution?.at
}

/** An approved card the agent has not reported on for longer than RESULT_OVERDUE_MS. Thread and Home share this check. */
export function resultOverdue(card: CardT, nowMs: number): boolean {
  const since = takenAt(card)
  return (
    card.state === 'resolved' &&
    card.resolution?.action === 'primary' &&
    since !== undefined &&
    nowMs - Date.parse(since) > RESULT_OVERDUE_MS
  )
}

export type EditDraft = { fields: Record<string, string>; body: string | undefined }

/** Only what changed. Null when nothing differs from the card as rendered. */
export function editsFromDraft(card: CardT, draft: EditDraft): CardEditsT | null {
  const fields = card.fields
    .filter((f) => f.editable && draft.fields[f.key] !== undefined && draft.fields[f.key] !== f.value)
    .map((f) => ({ key: f.key, value: draft.fields[f.key] as string }))
  const bodyChanged = isBodyEditable(card) && draft.body !== undefined && draft.body !== (card.body ?? '')
  if (fields.length === 0 && !bodyChanged) return null
  return { fields, ...(bodyChanged ? { body: draft.body as string } : {}) }
}

export function editedHashFor(card: CardT, edits: CardEditsT): string {
  return protocolEditedHash(bindingFrom(card), edits)
}

const DONE_VERB: Record<CardT['kind'], string> = {
  email: 'Sent',
  message: 'Sent',
  deploy: 'Deployed',
  push: 'Pushed',
  publish: 'Published',
  purchase: 'Paid',
  decision: 'Approved',
  generic: 'Done',
  schedule: 'Saved',
  permission: 'Answered',
  app_action: 'Done',
  config: 'Changed',
  dialog: 'Answered',
  undo: 'Undone',
  secret: 'Saved',
}
const FAIL_VERB: Record<CardT['kind'], string> = {
  email: 'send',
  message: 'send',
  deploy: 'deploy',
  push: 'push',
  publish: 'publish',
  purchase: 'pay',
  decision: 'finish',
  generic: 'finish',
  schedule: 'save',
  permission: 'finish',
  app_action: 'finish',
  config: 'change it',
  dialog: 'answer',
  undo: 'undo it',
  secret: 'save it',
}

/** What a refusing button did, by how its label starts (#1623): "Kill draft" reads Killed, "Deny" reads Denied. */
const REFUSED_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:kill\b|$)/i, 'Killed'],
  [/^cancel/i, 'Canceled'],
  [/^deny\b/i, 'Denied'],
  [/^decline\b/i, 'Declined'],
  [/^reject\b/i, 'Rejected'],
  [/^dismiss\b/i, 'Dismissed'],
  [/^stop\b/i, 'Stopped'],
  [/^abort\b/i, 'Aborted'],
  [/^(?:don['\u2019]t|do not) send\b/i, 'Not sent'],
  [/^don't make it$/i, 'Not made'],
  [/^don't change it$/i, 'Not changed'],
]
/** Labels that refuse but have no word of their own: "Not now", "Don't show", "No". */
const PLAIN_REFUSAL = /^(?:no|not now|not yet|don['\u2019]t|do not)\b/i

const refusedWord = (label: string) => REFUSED_WORDS.find(([re]) => re.test(label))?.[1]

/** A schedule card is signed with "Kill new job" and "Kill change"; the button says it in plain words. */
export function shownKillLabel(label: string): string {
  if (label === 'Kill new job') return "Don't make it"
  return label === 'Kill change' ? "Don't change it" : label
}

/**
 * Whether the card's second button says no. On a card the bridge made it can be an action of its own ("Retry", "Keep waiting"):
 * nothing is stopped or refused then.
 */
export function killRefuses(card: Pick<CardT, 'kill_label'>): boolean {
  const label = card.kill_label.trim()
  return refusedWord(label) !== undefined || PLAIN_REFUSAL.test(label)
}

/** One short word for a card ended with its second button, for a small status label (Home). */
export function killedWord(card: Pick<CardT, 'kill_label'>): string {
  return refusedWord(shownKillLabel(card.kill_label.trim())) ?? (killRefuses(card) ? 'Declined' : 'Answered')
}

const youChose = (label: string) => `You chose: ${label.replace(/\s+/g, ' ').trim()}`

/** The done word of an approved card: what the button the owner pressed meant, else the kind's own verb. */
function doneWord(card: CardT): string {
  const label = card.primary_label.trim()
  if (/^save\b/i.test(label)) return 'Saved'
  // only a tap on record says what the owner chose: a prompt answered at the terminal has none
  if (card.resolution?.action === 'primary') {
    // also the bridge's "Allow once" card for a deploy or publish command: the tap let it run, nothing says it deployed
    if (card.kind === 'permission' || /^allow\b/i.test(label)) return 'Allowed'
    if (card.kind === 'decision' && label !== '' && !/^approve\b/i.test(label)) return youChose(label)
  }
  return verbFor(DONE_VERB, card.kind)
}

/** The verb for a kind, or the generic card's verb for a kind this build does not know (own keys only: "constructor" is unknown). */
function verbFor(table: Record<CardT['kind'], string>, kind: string): string {
  return Object.hasOwn(table, kind) ? table[kind as CardT['kind']] : table.generic
}

/** True once the card can no longer be acted on (decided, failed, expired, superseded or past `expires_at`). */
export function isExpiredNow(card: CardT, nowMs: number): boolean {
  return card.state === 'pending' && cardExpiryMs(card) <= nowMs
}

/** The card's line says that what was approved did not work: the Mac or the agent reported a failure. */
export function isFailure(card: CardT): boolean {
  if (card.state === 'failed') return true
  const action = card.resolution?.action
  return card.state === 'done' && card.result?.ok === false && (action === undefined || action === 'primary')
}

/** A failed card's line, and whether that line already gives the reason (the Mac's own words, or our rewrite of them). */
function failureLine(card: CardT, agent: string): { line: string; saysWhy: boolean } {
  // The Mac says nothing ran (the request was gone, Apps were off), or that it cannot tell whether the agent got the
  // decision ('unknown'): "ask it to retry" would be wrong either way. Show the Mac's own words.
  if (card.result?.ran === false || card.result?.ran === 'unknown')
    return { line: `⚠ ${card.result.text}`, saysWhy: true }
  // an older bridge may say it in another host's words ("your computer", "your PC"); the line below is the Mac's,
  // turned into the host's by collapseLine
  if (card.kind === 'schedule' && /changed on your (?:Mac|computer|PC)\b/i.test(card.result?.text ?? ''))
    return { line: '⚠ The job changed on your Mac before you approved. Nothing was saved.', saysWhy: true }
  return { line: `⚠ Couldn't ${verbFor(FAIL_VERB, card.kind)} · Ask ${agent} to retry`, saysWhy: false }
}

/** What stands there for a permission card: the raw answer ("spawn python3 ENOENT") is code to a person, so it is behind Details. */
export const FAILED_IN_DETAILS = 'Open Details to see what happened.'

/** The reason to show under a failed card's line. Null when there is none, or when the line itself already says it. */
export function failureReason(card: CardT): string | null {
  if (!isFailure(card) || failureLine(card, '').saysWhy) return null
  const text = card.result?.text.trim()
  if (!text) return null
  return card.kind === 'permission' ? FAILED_IN_DETAILS : text
}

/**
 * Whether a failed card offers Try again. Only a card of a kind the agent makes (it can make a new one), never one the owner
 * refused, and never when the Mac cannot tell whether it ran (`ran: 'unknown'`): the owner checks first. When nothing ran
 * (`ran: false`: the agent never got the approval) asking again is safe, and the card's own words tell the owner to.
 */
export function canTryAgain(card: CardT): boolean {
  const action = card.resolution?.action
  return (
    isFailure(card) &&
    isAgentCardKind(card.kind) &&
    (action === undefined || action === 'primary') &&
    card.result?.ran !== 'unknown'
  )
}

/** Closed here because Claude took it back, or it was answered in the Claude app: that is the whole line, with no reason under it. */
export function answeredInClaude(card: Pick<CardT, 'state' | 'reason'>): string | null {
  if (card.state !== 'expired') return null
  if (card.reason === PERM_IN_CLAUDE.back) return "Claude took this request back, so it can't be answered here."
  if (card.reason === PERM_IN_CLAUDE.allowed) return '✓ Answered in Claude'
  return card.reason === PERM_IN_CLAUDE.refused ? '✕ Refused in Claude' : null
}

/** A needs-you dialog card that is no longer waiting: the words its result already carries (the bridge wrote them). */
function dialogLine(card: CardT, expired: boolean): string | null {
  if (card.state === 'pending') return expired ? '⌛ Expired' : null
  if (card.state === 'expired') return answeredInClaude(card) ?? '⌛ Expired'
  if (card.state === 'resolved')
    return dialogOf(card)?.dialog_kind === 'agent_question' ? '… Sending your answer' : '… Pressing the key on your Mac'
  const text = card.result?.text
  return text ? `${card.result?.ok ? '✓' : '⚠'} ${text}` : '✓ Answered'
}

// The codes the bridge sends with `state: 'expired'`, each worded for what its sender means. A Map: a code such as
// `constructor` must find nothing. `hash_mismatch` is not here: that card stays pending.
const EXPIRED_REASON_WORDS = new Map<string, string>([
  // the owner's tap was over ten minutes old when the relay took it (cards-ledger.ts), whatever the name says: the Mac may have been on
  ['mac_offline_too_long', 'Your tap took too long to arrive, so nothing ran and this card was closed.'],
  ['bridge_restarted', 'Talos restarted on your Mac, so this card was closed.'],
  ['bridge_stopped', 'Talos stopped on your Mac, so this card was closed.'],
  ['session_ended', 'Talos restarted on your Mac, so this prompt can no longer be answered here.'],
  ['relay_off', 'Talos stopped relaying permission prompts, so this card was closed.'],
  ['permission_repeat', 'You cleared this card. Nothing was sent: the prompt is still open at your Mac.'],
  ['card_not_pending', 'This card was already closed on your Mac.'],
  ['permission_closed', 'That prompt can no longer be answered from here, so this card was closed.'],
  ['hook_gone', 'Talos lost touch with the prompt, so this card was closed.'],
  ['owner_stopped', 'You stopped your agent, so this card was closed.'],
  ['replaced_by_hook', 'A newer card for the same request replaced this one.'],
  ['prompt_over', 'The prompt was already over, so this card was closed.'],
  ['timeout', 'Nobody answered in time, so this card was closed.'],
  ['timeout_ask_again', 'Nobody answered in time, so this card was closed.'],
  ['send_failed', 'Talos could not finish sending this, so this card was closed.'],
  ['unblocked', 'Nobody answered in time, so your agent carried on without an answer.'],
])

// One word, or words joined by punctuation, is a code. A sentence has a space or ends in a full stop.
const REASON_CODE = /^[a-z0-9]+(?:[_.:/-]+[a-z0-9]+)*$/i

/**
 * Why an expired card ended, in plain words, for one muted line under it. Null when there is nothing to add: a card that is
 * not expired, no reason, the bare `expired` (it says what the line already does), or a machine code this app has no words for.
 * Free text from the bridge is shown as it is (the caller shows its hidden characters); our own words name the host's computer.
 */
export function expiredReasonLine(card: Pick<CardT, 'state' | 'reason'>, host: Host | null = 'mac'): string | null {
  const r = card.reason?.trim()
  if (card.state !== 'expired' || !r || r === 'expired') return null
  if (!REASON_CODE.test(r)) return r
  const words = EXPIRED_REASON_WORDS.get(r)
  return words === undefined ? null : placeWords(words, host)
}

// These end the card, not the prompt: the agent may still be waiting at the Mac.
const PROMPT_MAY_BE_OPEN: readonly string[] = ['mac_offline_too_long', 'bridge_stopped', 'send_failed', 'hook_gone']

/** `expiredReasonLine` for a dialog card: where the prompt itself may still be open, it also says where to answer it. */
export function expiredDialogReasonLine(card: Pick<CardT, 'state' | 'reason'>, host: Host | null): string | null {
  const line = expiredReasonLine(card, host)
  if (line === null || !PROMPT_MAY_BE_OPEN.includes(card.reason?.trim() ?? '')) return line
  return `${line} ${placeWords('If your agent is still waiting, answer it at your Mac.', host)}`
}

// The relay has the tap. Only the Mac can say which answer it accepted.
export const awaitingConfirmation = (card: CardT): boolean => card.state === 'resolved' && !card.resolution
export const WAITING_FOR_MAC = 'Waiting for your Mac to confirm'

/**
 * The one-line summary shown after a decision (8.4 / 8.7). Null for a live pending card.
 */
export function collapseLine(card: CardT, o: { agent: string; nowMs: number; host?: Host | null }): string | null {
  // the Mac's words (the default), or only their place words for another host (lib/hostWords.ts)
  const line = macCollapseLine(card, o)
  return o.host === undefined || o.host === 'mac' || line === null ? line : placeWords(line, o.host)
}

function macCollapseLine(card: CardT, o: { agent: string; nowMs: number }): string | null {
  if (awaitingConfirmation(card)) return WAITING_FOR_MAC
  if (card.kind === 'dialog') return dialogLine(card, isExpiredNow(card, o.nowMs))
  const at = (iso: string | undefined) => (iso ? ` ${formatClock(iso)}` : '')
  // Only that it expired: a card the relay left out of `ready`, or one past its time, may still have been decided here or
  // on another device, so the phone does not say what ran.
  const expired = () => '⌛ Expired'
  switch (card.state) {
    case 'pending':
      return isExpiredNow(card, o.nowMs) ? expired() : null
    case 'expired':
      return answeredInClaude(card) ?? expired()
    case 'superseded':
      // an agent's card is a draft; a card the bridge made (the busy-thread offer, a session error) is replaced by a card
      return isAgentCardKind(card.kind) ? '↻ Replaced by a newer draft' : '↻ Replaced by the newer card below'
    case 'failed':
      return failureLine(card, o.agent).line
    case 'resolved':
    case 'done': {
      const r = card.resolution
      if (r?.action === 'kill')
        return `${killRefuses(card) ? '✕' : '✓'} ${refusedWord(shownKillLabel(card.kill_label.trim())) ?? youChose(card.kill_label)}${at(r.at)}`
      if (r?.action === 'revise') return `↻ Asked ${o.agent} to change it${at(r.at)}`
      if (r?.action === 'expired') return expired()
      if (card.state === 'resolved') {
        if (resultOverdue(card, o.nowMs)) return `⚠ No result reported yet · Ask ${o.agent} how it went`
        return `… Working on it${at(r?.at)}`
      }
      if (card.result && !card.result.ok) return failureLine(card, o.agent).line
      // nothing ran and nothing failed: the card's own words say why it ended ("Your agent has already answered.")
      if (card.result?.ran === false) return `✓ ${card.result.text}`
      // Nothing says it was approved (no approval on record, no result): never claim it was sent.
      if (r?.action !== 'primary' && !card.result) return '✓ Finished'
      return `✓ ${doneWord(card)}${at(card.result?.at ?? r?.at)}`
    }
  }
}

/** A thread that stopped or was cut (session-error-cards.ts): the bridge makes it as a `config` card, and it is about no setting. */
export const aboutThread = (card: Pick<CardT, 'kind' | 'payload'>): boolean =>
  card.kind === 'config' && !!(card.payload as { session_error?: unknown } | null | undefined)?.session_error

/** The word at the top of a card. A kind this build does not know reads as the generic one (KindIcon.tsx). */
export const kindLabel = (card: Pick<CardT, 'kind' | 'payload'>): string =>
  aboutThread(card)
    ? 'Thread'
    : CARD_KIND_TABLE[Object.hasOwn(CARD_KIND_TABLE, card.kind) ? card.kind : 'generic'].label

/** "m:ss" for a countdown. */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Under this much time left, the countdown replaces the clock time. */
export const COUNTDOWN_WINDOW_MS = 15 * 60 * 1000
