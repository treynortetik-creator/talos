// The `needs_you` an answered card ended, kept until the Mac has judged that answer. The relay ends the mark as it takes the tap,
// but a Mac that slept may refuse the tap (the card ran out, the tap is too old): then nothing was decided, and the mark comes back.
// One sealed row per thread in core_state, so a relay restart keeps it. `Store.setStatus` drops the row: any status written
// after the mark ended (the agent's own, or one the relay derives) is newer, and wins.
import type { CardT, ThreadStatusT } from '@talos-app/protocol'
import { openJson, sealJson } from './crypto.ts'
import type { Store } from './store.ts'

/** `cards`: the answered cards the Mac has not judged yet. */
type Kept = { status: ThreadStatusT; cards: string[] }

/** The kept row of a thread in core_state. */
export const keptKey = (threadId: string) => `needs_you_kept:${threadId}`

function read(store: Store, threadId: string): Kept | null {
  const key = keptKey(threadId)
  const r = store.db.prepare('select value from core_state where key = ?').get(key) as { value: Buffer } | undefined
  if (!r) return null
  try {
    return openJson<Kept>(store.crypto, r.value, `core_state:${key}`)
  } catch {
    return null // a row that no longer opens restores nothing; it must not stop the card's own update
  }
}

/** Sealed: the mark's label is the agent's words. */
function write(store: Store, threadId: string, kept: Kept): void {
  const key = keptKey(threadId)
  store.db
    .prepare('insert or replace into core_state (key, value) values (?, ?)')
    .run(key, sealJson(store.crypto, kept, `core_state:${key}`))
}

/** Every card the relay still holds of that thread, whatever its state. A row that no longer opens is left out. */
function threadCards(store: Store, threadId: string): CardT[] {
  const rows = store.db.prepare('select card_id id from core_cards where thread_id = ?').all(threadId) as Array<{
    id: string
  }>
  return rows.flatMap((r) => {
    try {
      return store.getCard(r.id) ?? []
    } catch {
      return []
    }
  })
}

/** A permission is Claude Code's question about one tool call, never what the agent's own mark is about: it neither ends nor holds it. */
const permission = (card: CardT) => card.kind === 'permission'

/** Whether a card in `threadId` that the mark may be about still waits for its answer: pending, and not past the relay's own expiry. */
export function hasOpenCard(store: Store, threadId: string, now: number): boolean {
  const sql = "select card_id id from core_cards where thread_id = ? and state = 'pending' and expires_at > ?"
  const rows = store.db.prepare(sql).all(threadId, now) as Array<{ id: string }>
  return rows.some((r) => {
    try {
      const card = store.getCard(r.id)
      return !!card && !permission(card)
    } catch {
      return true // it no longer opens: it may be the question
    }
  })
}

/** The owner's answer to this card as the Mac took it, if it did. */
const answerOf = (card: CardT) =>
  card.resolution && card.resolution.action !== 'expired' ? card.resolution : undefined

/**
 * The cards tied to this one by replacement, either way and through others, as the Mac's own ledger ties them: a card made after
 * the one it names was already answered (a change was asked for) is a new question, not a replacement of an open one.
 */
function linkedCards(store: Store, card: CardT): CardT[] {
  const all = new Map(threadCards(store, card.thread_id).map((c) => [c.id, c]))
  const replaces = (c: CardT, old: CardT) => {
    if (c.supersedes !== old.id) return false
    const answer = answerOf(old)
    return !answer || Date.parse(answer.taken_at ?? answer.at) > Date.parse(c.created_at)
  }
  const found = new Set([card])
  // a Set iterates what is added to it on the way, so this walks the whole chain
  for (const at of found) {
    all.delete(at.id)
    for (const c of all.values()) if (replaces(c, at) || replaces(at, c)) found.add(c)
  }
  found.delete(card)
  return [...found]
}

/**
 * When the owner answered (ISO, `resolution.at`), if this word of the Mac is the first the relay hears of it: they pressed the
 * button on the Mac itself, so no tap came through the relay, or the Mac has now withdrawn the replacement (or the original) of
 * the card they answered, which the relay still held open when it took the tap. Null for everything else.
 */
export function answeredOnMac(store: Store, before: CardT | null, cardId: string): string | null {
  const card = before && store.getCard(cardId)
  if (!card) return null
  const answer = answerOf(card)
  if (answer && !answerOf(before)) {
    if (before.state !== 'resolved') return answer.at // no tap was taken here
    return linkedCards(store, card).some((c) => c.state === 'superseded') ? answer.at : null
  }
  if (card.state !== 'superseded' || before.state === 'superseded') return null
  return linkedCards(store, card).map(answerOf).find(Boolean)?.at ?? null
}

/** Keeps the mark just ended with every answer in the thread still on its way. Call after the `idle` is written. */
export function keepNeedsYou(store: Store, status: ThreadStatusT): void {
  const waiting = (c: CardT) => c.state === 'resolved' && !c.resolution && !c.result && !permission(c)
  const cards = threadCards(store, status.thread_id).filter(waiting)
  if (cards.length > 0) write(store, status.thread_id, { status, cards: cards.map((c) => c.id) })
}

/** The owner has dealt with the thread another way: a message, or Mark done on the row of that very mark (`since`). */
export function forgetNeedsYou(store: Store, threadId: string, since?: string): void {
  if (since !== undefined && Date.parse(since) !== Date.parse(read(store, threadId)?.status.since ?? '')) return
  store.deleteState(keptKey(threadId))
}

/**
 * What the Mac made of an answered card, read from the card's row. Returns the mark to put back when the answer decided nothing:
 * the card is open again, ran out, was replaced, or (`notTaken`) the answer was refused or lost with the card left as it was.
 */
export function judgeAnswer(store: Store, cardId: string, notTaken = false): ThreadStatusT | null {
  let card: CardT | null
  try {
    card = store.getCard(cardId)
  } catch {
    return null
  }
  if (!card) return null
  const kept = read(store, card.thread_id)
  if (!kept?.cards.includes(cardId)) return null
  // the result of a card that was closed or ran out only says that; it is no word on an answer
  const decided =
    answerOf(card) || ['done', 'failed'].includes(card.state) || (card.state === 'resolved' && card.result)
  if (!decided && card.state === 'resolved' && !notTaken) return null // no word from the Mac yet
  // of two cards that replace each other the Mac takes one answer and retires the other: that owner has answered
  const retired = card.state === 'superseded' && linkedCards(store, card).some(answerOf)
  if (!decided && !retired) return kept.status
  const cards = kept.cards.filter((id) => id !== cardId)
  if (cards.length === 0) store.deleteState(keptKey(card.thread_id))
  else write(store, card.thread_id, { status: kept.status, cards })
  return null
}
