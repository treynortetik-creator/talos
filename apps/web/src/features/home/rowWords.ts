// What a Home row says: its title and the line under it. Shared by Home and the bell, so both read a row the same way.
import { type CardT, explainShown, isAgentCardKind } from '@talos-app/protocol'
import { explainedMore, knows, plainSentence, plainTitle, plainWarnings } from '@talos-app/protocol/plain-call'
import { isAltered } from '../cards/logic.ts'
import { cardShownTitle } from '../cards/phonePermission.ts'
import { revealHidden } from '../cards/util.ts'
import type { HomeRow } from './groups.ts'

/** The command and a tool's raw result stay on the card itself: a row only says where to look. */
const OPEN_TO_SEE = 'Open it to see what it does.'
const OPEN_TO_SEE_ENDED = 'Open it to see what happened.'

/** Why a card did not go through. The Mac's own sentence stays when it knows that nothing ran, or cannot tell (check before trying again). */
export function endedReason(card: CardT): string {
  const macSays = card.result?.ran === false || card.result?.ran === 'unknown'
  return (isAgentCardKind(card.kind) || macSays ? card.result?.text.trim() : '') || OPEN_TO_SEE_ENDED
}

/** A tool's name as words: "create_page" and "createPage" both read "Create page". */
function toolWords(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => (/^[A-Z][a-z0-9]*$/.test(w) ? w.toLowerCase() : w))
    .join(' ')
  return words === '' ? name : words.charAt(0).toUpperCase() + words.slice(1)
}

/** The first destination line of a card, which on an app's card is the tool it will run. A schedule's says where it runs: what it does is said instead, where the card has that line. */
function firstLine(card: CardT): string | undefined {
  const does = card.kind === 'schedule' ? card.destination.find((d) => d.label === 'Does') : undefined
  if (does) return does.value
  const first = card.destination[0]
  if (!first) return undefined
  return card.kind === 'app_action' && first.label === 'Tool' ? toolWords(first.value) : first.value
}

/**
 * What a card that waits for a yes says, in the card's own words: its strongest warning, else the sentence on its face when Talos's
 * words cover the call and the card has nothing to add. Otherwise the row only says where to look, so it never sounds calmer than the card.
 */
function pendingWords(card: CardT): string {
  const shown = explainShown(card.explain, card.created_at, Date.parse(card.created_at))
  const warned = plainWarnings(card, shown)[0]?.text
  if (warned) return warned
  const own = card.warning || (shown.kind === 'ready' && shown.explain.mismatch) ? null : plainSentence(card)
  return own !== null && knows(card, own) === 'said' && explainedMore(card, shown) === null ? own : OPEN_TO_SEE
}

/** An agent's own card speaks for itself, also about why it failed. What a tool or the computer answered is left to the card. */
function cardReason(card: CardT): string {
  if (card.state === 'pending' && isAltered(card)) return 'Altered in transit. Do not approve.'
  if (card.kind === 'permission') {
    if (card.state === 'pending') return pendingWords(card)
    if (card.state === 'failed' || card.result?.ok === false) return endedReason(card)
    const did = card.resolution?.action
    return did === 'primary' ? 'You allowed this.' : did === 'kill' ? 'You said no.' : 'This is closed.'
  }
  if (card.state === 'pending') return card.summary ?? firstLine(card) ?? `${card.primary_label}?`
  if (!isAgentCardKind(card.kind) && (card.state === 'failed' || card.result?.ok === false)) return endedReason(card)
  return card.result?.text ?? card.summary ?? card.title
}

/** The card's own title. A decided permission card's stored title names its tool, so that one is put in words. */
function cardTitle(card: CardT): string {
  if (card.kind !== 'permission') return card.title
  const shown = cardShownTitle(card)
  return card.state !== 'pending' && /^Allow [\w.-]+\?$/.test(shown) ? plainTitle(card) : shown
}

export function rowReason(row: HomeRow): string {
  if (row.kind === 'card') return revealHidden(cardReason(row.card))
  if (row.kind === 'snoozed') return row.item.agent_summary ?? row.item.summary
  if (row.reason) return row.reason
  if (row.status?.label) return row.status.label
  if (row.unread > 0) return `${row.unread} new`
  const st = row.status?.state
  if (st === 'needs_you') return 'Waiting on you'
  return st === 'working' ? 'Working…' : st === 'queued' ? 'Waiting its turn' : st === 'on_call' ? 'On a call' : 'Idle'
}

export function rowTitle(row: HomeRow): string {
  if (row.kind === 'card') return revealHidden(cardTitle(row.card))
  if (row.kind === 'snoozed') return row.item.title
  return row.thread.name
}
