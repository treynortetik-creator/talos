// The order of a thread's rows: messages and cards as the chat draws them. Pure, so a test can drive it. Timeline.tsx draws them.
import { type CardT, type MessageT, QUEUED_AFTER_NAME, QUEUED_START } from '@talos-app/protocol'
import { byPlace, placeSeqOf } from '../../lib/historyPlace.ts'
import { needsOwnerNow, placedAt } from '../cards/logic.ts'
import { joinSpoken } from './spokenFollowUp.ts'

export type Row = { key: string; at: string; message?: MessageT; card?: CardT; repeat?: number }

/** How far a row's time may be ahead of now and still be believed: clocks differ a little, and `now` ticks every 30 s. */
const CLOCK_SLACK_MS = 60_000
export const isAhead = (t: number, nowMs: number) => t > nowMs + CLOCK_SLACK_MS

/**
 * Messages plus any card of this thread that has no card message of its own, in order. Pure, so a test can drive it.
 */
export function orderTimelineRows(messages: MessageT[], cards: CardT[], nowMs: number = Date.now()): Row[] {
  const withMessage = new Set(messages.filter((m) => m.kind === 'card' && m.card_id).map((m) => m.card_id))
  // Stored messages, including pending cards, follow the relay's sequence. Local messages and waiting cards without
  // a sequence follow the stored rows. Decided cards sit in history at their action time (or creation time if nobody
  // acted), and that same time puts the day divider in the right place.
  const stored: Row[] = []
  const local: Row[] = []
  const notices: Row[] = [] // the app's own notes: placed by their time, not after the stored rows
  const past: Row[] = []
  const byId = new Map(cards.map((c) => [c.id, c]))
  const waiting = (c: CardT | undefined) => c !== undefined && needsOwnerNow(c, nowMs)
  for (const m of joinSpoken(messages)) {
    const c = m.kind === 'card' && m.card_id ? byId.get(m.card_id) : undefined
    const row = { key: m.id, at: m.created_at, message: m }
    // A sequenced card stays in place until we know its state has left pending.
    if (placeSeqOf(m) !== undefined && (c === undefined || c.state === 'pending')) stored.push(row)
    else if (m.kind === 'card' && m.card_id && !waiting(c)) past.push({ ...row, at: c ? placedAt(c) : row.at })
    else if (m.author === 'system' && m.kind === 'text') notices.push(row)
    else local.push(row)
  }
  for (const c of cards) {
    if (withMessage.has(c.id)) continue
    if (waiting(c)) local.push({ key: c.id, at: c.created_at, card: c })
    else past.push({ key: c.id, at: placedAt(c), card: c })
  }
  stored.sort((a, b) => byPlace(a.message as MessageT, b.message as MessageT))
  // Local messages keep the order they were added: a clock moved back between two sends must not swap them. A message
  // never sorts earlier than the local message added before it; cards still go by their own time.
  let latestLocal = Number.NEGATIVE_INFINITY
  const localAt = new Map<Row, number>()
  for (const r of local) {
    let t = Date.parse(r.at)
    if (r.message && !r.card) {
      t = Math.max(t, latestLocal)
      latestLocal = t
    }
    localAt.set(r, t)
  }
  local.sort((a, b) => (localAt.get(a) as number) - (localAt.get(b) as number)) // stable: ties keep insertion order
  past.sort((a, b) => {
    const byTime = Date.parse(a.at) - Date.parse(b.at)
    if (byTime) return byTime
    // A card's ID stays the same when its history message arrives. Use it to break time ties across sources.
    const aId = a.message?.card_id ?? a.key
    const bId = b.message?.card_id ?? b.key
    if (aId === bId) return 0
    return aId < bId ? -1 : 1
  })
  const merged: Row[] = []
  let i = 0
  for (const r of stored) {
    while (i < past.length && Date.parse((past[i] as Row).at) < Date.parse(r.at)) merged.push(past[i++] as Row)
    merged.push(r)
  }
  const out = [...merged, ...past.slice(i)]
  // A notice (no sequence) is about the moment it names, which may be hours before the newest stored row: it goes before
  // the first row that is later than it, never blindly last. Equal times keep arrival order.
  notices.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  for (const n of notices) {
    const t = Date.parse(n.at)
    let at = out.length
    while (at > 0 && Date.parse((out[at - 1] as Row).at) > t) at--
    out.splice(at, 0, n)
  }
  out.push(...local)
  // A row can be older than the row above it: a card kept at the bottom, or an owner message that waited in the outbox
  // (it keeps the time Send was pressed, stored or not). The row time the day heading reads never goes earlier than the
  // row above it, for every row: no "Yesterday" heading after "Today". The bubble keeps its own time.
  // A time still ahead of now came from a wrong clock: it is not a floor, or every later row would go under its day.
  let top = Number.NEGATIVE_INFINITY
  return out.map((r) => {
    const t = Date.parse(r.at)
    if (t < top) return { ...r, at: new Date(top).toISOString() }
    if (t > top && !isAhead(t, nowMs)) top = t
    return r
  })
}

/** Key of the oldest stored message row: it changes on every page of older messages, even when a card stays first. */
export function oldestStoredKey(rows: Row[]): string | undefined {
  let oldest: string | undefined
  let firstSeq = Infinity
  for (const row of rows) {
    const seq = row.message?.seq
    if (seq !== undefined && seq < firstSeq) {
      firstSeq = seq
      oldest = row.key
    }
  }
  return oldest
}

/** Each rewind keeps its own interval, so continuing the chat does not bring back an older discarded stretch. */
export function rewoundMessages(messages: readonly MessageT[]): Set<string> {
  const ranges = messages.flatMap((m) =>
    m.author === 'system' && m.seq !== undefined && m.rewind_after_seq !== undefined
      ? [{ after: m.rewind_after_seq, before: Math.min(m.seq, (m.rewind_through_seq ?? m.seq) + 1) }]
      : [],
  )
  return new Set(
    messages
      .filter(
        (m) =>
          m.rewind_after_seq === undefined &&
          m.seq !== undefined &&
          ranges.some((range) => m.seq! > range.after && m.seq! < range.before),
      )
      .map((m) => m.id),
  )
}

const isQueuedNotice = (m: MessageT): boolean =>
  m.author === 'system' && !!m.text?.startsWith(QUEUED_START) && m.text.includes(QUEUED_AFTER_NAME)

/**
 * The lines "Your message hasn't reached … yet" that are over: the agent wrote after them, and no message from before them still waits
 * (`waitingSince`: when the oldest one that waits began to). An answer to something else leaves the line where it is.
 */
export function answeredNotices(messages: readonly MessageT[], waitingSince: string | undefined): Set<string> {
  const after = (a: MessageT, b: MessageT) =>
    a.seq !== undefined && b.seq !== undefined ? a.seq > b.seq : Date.parse(a.created_at) > Date.parse(b.created_at)
  const waits = (m: MessageT) => waitingSince !== undefined && Date.parse(waitingSince) <= Date.parse(m.created_at)
  return new Set(
    messages
      .filter((m) => isQueuedNotice(m) && !waits(m) && messages.some((a) => a.author === 'agent' && after(a, m)))
      .map((m) => m.id),
  )
}
