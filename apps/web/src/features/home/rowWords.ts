// What a Home row says: its title and the line under it. Shared by Home and the bell, so both read a row the same way.
import type { CardT } from '@talos-app/protocol'
import { LEGACY_TOO_LONG_BODY, PERMISSION_TOO_LONG_BODY } from '@talos-app/protocol'
import { isAltered } from '../cards/logic.ts'
import { talosToolWordsOf } from '../cards/talosToolWords.ts'
import { revealHidden } from '../cards/util.ts'
import type { HomeRow } from './groups.ts'

/** "2 lines: " goes first, so a long first line cannot clip the flag off the row and let a harmless first line stand in for the whole call. */
function withLineCount(lines: string[]): string | undefined {
  const shown = lines.filter((l) => l.trim() !== '').map((l) => l.trim())
  if (shown.length === 0) return undefined
  return shown.length > 1 ? `${shown.length} lines: ${shown[0]}` : shown[0]
}

/** What a tool-permission card asks to run, on one line: the command when the call carries one, else the call's first line. More lines are counted up front. */
function permissionCallLine(card: CardT): string | undefined {
  if (card.kind !== 'permission') return undefined
  const body = card.body ?? ''
  if (body === '' || body === PERMISSION_TOO_LONG_BODY || body === LEGACY_TOO_LONG_BODY) return undefined
  const words = talosToolWordsOf(card)
  if (words) return withLineCount(words.lines)
  let text = body
  try {
    const input = JSON.parse(body)
    if (input && typeof input.command === 'string' && input.command.trim()) text = input.command
  } catch {
    // a shortened preview is not JSON: its own first line is the call
  }
  return withLineCount(text.split('\n'))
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

/** The first destination line of a card, which on an app's card is the tool it will run. */
function firstLine(card: CardT): string | undefined {
  const first = card.destination[0]
  if (!first) return undefined
  return card.kind === 'app_action' && first.label === 'Tool' ? toolWords(first.value) : first.value
}

export function rowReason(row: HomeRow): string {
  if (row.kind === 'card') {
    const { card } = row
    const call = card.state === 'pending' && isAltered(card) ? undefined : permissionCallLine(card)
    if (call && card.state === 'failed' && card.result?.text) return revealHidden(`${call}: ${card.result.text}`)
    if (call) return revealHidden(call)
    if (card.state === 'pending' && isAltered(card)) return 'Altered in transit. Do not approve.'
    if (card.state === 'pending') return revealHidden(card.summary ?? firstLine(card) ?? `${card.primary_label}?`)
    return revealHidden(card.result?.text ?? card.summary ?? card.title)
  }
  if (row.kind === 'snoozed') return row.item.agent_summary ?? row.item.summary
  if (row.reason) return row.reason
  if (row.status?.label) return row.status.label
  if (row.unread > 0) return `${row.unread} new`
  const st = row.status?.state
  if (st === 'needs_you') return 'Waiting on you'
  return st === 'working' ? 'Working…' : st === 'queued' ? 'Waiting its turn' : st === 'on_call' ? 'On a call' : 'Idle'
}

export function rowTitle(row: HomeRow): string {
  if (row.kind === 'card') return revealHidden(row.card.title)
  if (row.kind === 'snoozed') return row.item.title
  return row.thread.name
}
