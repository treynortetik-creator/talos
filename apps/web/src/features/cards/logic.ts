// Pure card logic (spec 8.4). No React here, so the hash rules are unit-testable.
import {
  bindingFrom,
  CARD_KIND_TABLE,
  CARD_KINDS,
  type CardEditsT,
  type CardKind,
  type CardT,
  cardExpiryMs,
  type Host,
  isAgentCardKind,
  isBodyEditable,
  payloadHash,
  editedHash as protocolEditedHash,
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
}

/** The word for a card the owner killed: "Cancelled" when the button they tapped said Cancel, else "Killed" (#1623). */
export function killedWord(card: Pick<CardT, 'kill_label'>): string {
  return /^cancel/i.test(card.kill_label.trim()) ? 'Cancelled' : 'Killed'
}

/** The done word of an approved card: the button's own verb when it saved (a publish card that only writes a file). */
function doneWord(card: CardT): string {
  return /^save\b/i.test(card.primary_label.trim()) ? 'Saved' : verbFor(DONE_VERB, card.kind)
}

/** The verb for a kind, or the generic card's verb for a kind this build does not know (own keys only: "constructor" is unknown). */
function verbFor(table: Record<CardT['kind'], string>, kind: string): string {
  return Object.hasOwn(table, kind) ? table[kind as CardT['kind']] : table.generic
}

/** True once the card can no longer be acted on (decided, failed, expired, superseded or past `expires_at`). */
export function isExpiredNow(card: CardT, nowMs: number): boolean {
  return card.state === 'pending' && cardExpiryMs(card) <= nowMs
}

/** A needs-you dialog card that is no longer waiting: the words its result already carries (the bridge wrote them). */
function dialogLine(card: CardT, expired: boolean): string | null {
  if (card.state === 'pending') return expired ? '⌛ Expired' : null
  if (card.state === 'expired') return '⌛ Expired'
  if (card.state === 'resolved') return '… Pressing the key on your Mac'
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
  ['permission_closed', 'That prompt can no longer be answered from here, so this card was closed.'],
  ['hook_gone', 'Talos lost touch with the prompt, so this card was closed.'],
  ['replaced_by_hook', 'A newer card for the same request replaced this one.'],
  ['prompt_over', 'The prompt was already over, so this card was closed.'],
  ['timeout', 'Nobody answered in time, so this card was closed.'],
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

/**
 * The one-line summary shown after a decision (8.4 / 8.7). Null for a live pending card.
 */
export function collapseLine(
  card: CardT,
  o: { agent: string; timeZone?: string; nowMs: number; host?: Host | null },
): string | null {
  // the Mac's words (the default), or only their place words for another host (lib/hostWords.ts)
  const line = macCollapseLine(card, o)
  return o.host === undefined || o.host === 'mac' || line === null ? line : placeWords(line, o.host)
}

function macCollapseLine(card: CardT, o: { agent: string; timeZone?: string; nowMs: number }): string | null {
  if (card.kind === 'dialog') return dialogLine(card, isExpiredNow(card, o.nowMs))
  const at = (iso: string | undefined) => (iso ? ` ${formatClock(iso, o.timeZone)}` : '')
  // Only that it expired: a card the relay left out of `ready`, or one past its time, may still have been decided here or
  // on another device, so the phone does not say what ran.
  const expired = () => '⌛ Expired'
  switch (card.state) {
    case 'pending':
      return isExpiredNow(card, o.nowMs) ? expired() : null
    case 'expired':
      return expired()
    case 'superseded':
      // an agent's card is a draft; a card the bridge made (the busy-thread offer, a session error) is replaced by a card
      return isAgentCardKind(card.kind) ? '↻ Replaced by a newer draft' : '↻ Replaced by the newer card below'
    case 'failed':
      // The Mac says nothing ran (the request was gone, Apps were off), or that it cannot tell whether the agent got the
      // decision ('unknown'): "ask it to retry" would be wrong either way. Show the Mac's own words.
      if (card.result?.ran === false || card.result?.ran === 'unknown') return `⚠ ${card.result.text}`
      // an older bridge may say it in another host's words ("your computer", "your PC"); the line below is the Mac's,
      // turned into the host's by collapseLine
      if (card.kind === 'schedule' && /changed on your (?:Mac|computer|PC)\b/i.test(card.result?.text ?? ''))
        return '⚠ The job changed on your Mac before you approved. Nothing was saved.'
      return `⚠ Couldn't ${verbFor(FAIL_VERB, card.kind)} · Ask ${o.agent} to retry`
    case 'resolved':
    case 'done': {
      const r = card.resolution
      if (r?.action === 'kill') return `✕ ${killedWord(card)}${at(r.at)}`
      if (r?.action === 'revise') return `↻ Asked ${o.agent} to change it${at(r.at)}`
      if (r?.action === 'expired') return expired()
      if (card.state === 'resolved') {
        if (resultOverdue(card, o.nowMs)) return `⚠ No result reported yet · Ask ${o.agent} how it went`
        return `… Working on it${at(r?.at)}`
      }
      if (card.result && !card.result.ok) return `⚠ Couldn't ${verbFor(FAIL_VERB, card.kind)} · Ask ${o.agent} to retry`
      // Nothing says it was approved (no approval on record, no result): never claim it was sent.
      if (r?.action !== 'primary' && !card.result) return '✓ Finished'
      return `✓ ${doneWord(card)}${at(card.result?.at ?? r?.at)}`
    }
  }
}

/** One entry per card kind, read from the kind table (CARD_KIND_TABLE), so a kind cannot lack one. */
export const KIND_LABEL = Object.fromEntries(
  CARD_KINDS.map((k) => [k, { icon: CARD_KIND_TABLE[k].glyph, label: CARD_KIND_TABLE[k].label }]),
) as Record<CardKind, { icon: string; label: string }>

/** "m:ss" for a countdown. */
export function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Under this much time left, the countdown replaces the clock time. */
export const COUNTDOWN_WINDOW_MS = 15 * 60 * 1000
