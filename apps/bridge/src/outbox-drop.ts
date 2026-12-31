// An outbox row the bridge gave up on: the relay refused it for good, it is too large to send, or (never a reply or a
// card) it waited out the retention window. Nothing else will ever say so, so this does: the agent is told, in the thread
// the frame was for, which reply or card it was; and for a reply or a card the owner gets a line in that thread too.
import { newId } from '@talos-app/protocol'
import { agentReads, type BridgeContext, defaultThreadRef, postSystemNotice, threadRef } from './context.ts'
import { cardUpdateFrame, replyFrame } from './frames-out.ts'
import { systemNotification } from './notify.ts'
import { say } from './owner-words.ts'
import type { DropReason } from './transport.ts'

type Dropped = {
  id: string
  type: string
  json?: string
  reason: DropReason
  cardKind?: string
  /** The card of a `card.create`, kept beside the JSON in the outbox. */
  cardId?: string
  ageMs?: number
  attempts?: number
}

const EXCERPT_CHARS = 160
const excerpt = (text: string) => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > EXCERPT_CHARS ? `${one.slice(0, EXCERPT_CHARS)}…` : one
}
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

/** What the dropped frame was, read from the frame itself and the Mac's own records. Never throws: a row may be damaged. */
function describe(
  ctx: BridgeContext,
  row: Dropped,
): { thread?: string; agent?: string; owner?: string; replyId?: string; cardId?: string } {
  // a card.create whose JSON is damaged is still known by the id kept beside it; its title and thread come from the Mac's own records
  const known = row.type === 'card.create' ? row.cardId : undefined
  let f: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(row.json ?? '')
    if (typeof parsed === 'object' && parsed !== null) f = parsed as Record<string, unknown>
    else if (!known) return {}
  } catch {
    if (!known) return {}
  }
  if (row.type === 'reply') {
    const m = (f.message ?? {}) as Record<string, unknown>
    const id = str(m.id)
    const said = excerpt((id ? agentReads(ctx, { id, text: str(m.text) }) : str(m.text)) ?? '')
    return {
      ...(str(m.thread_id) ? { thread: str(m.thread_id) as string } : {}),
      ...(id ? { replyId: id } : {}),
      agent: `It was ${id ? `message ${id}` : 'a reply'}${said ? `: "${said}"` : ''}. The owner never saw it and it is no longer in the history.`,
      // A dropped notice of the bridge's own gets no notice in turn: against a relay that refuses every reply, each
      // one would raise the next.
      ...(m.author === 'system'
        ? {}
        : { owner: `A reply from your agent couldn't be delivered${said ? `: "${said}"` : '.'}` }),
    }
  }
  if (row.type === 'card.create' || row.type === 'card.update') {
    const card = (f.card ?? {}) as Record<string, unknown>
    const id = known ?? str(f.card_id) ?? str(card.id)
    if (!id) return {}
    // the card's own row in the history carries its title; the ledger knows its thread
    const title = str(card.title) ?? ctx.store.getMessage(`m_${id.slice(2)}`)?.text?.split('\n')[0]
    const thread = str(card.thread_id) ?? ctx.ledger.get(id)?.thread_id
    const named = `card ${id}${title ? ` ("${excerpt(title)}")` : ''}`
    return {
      ...(thread ? { thread } : {}),
      cardId: id,
      agent:
        row.type === 'card.create'
          ? `It was ${named}. ${row.reason === 'refused' ? 'The owner never saw the card.' : 'The owner most likely never saw the card, and it is closed now.'}`
          : `It was an update to ${named}${str(f.state) ? `, to state "${str(f.state)}"` : ''}. The app may still show the card as it was before.`,
      owner:
        row.type === 'card.create'
          ? `A card from your agent couldn't be delivered${title ? `: "${excerpt(title)}"` : '.'}`
          : `An update to ${title ? `the card "${excerpt(title)}"` : 'a card'} couldn't be delivered, so the card here may show an old state.`,
    }
  }
  return {}
}

/** Why, and what to do, as the owner reads it. A row that only waited too long may have arrived (its ack lost): say so. */
function ownerWhy(row: Dropped): string {
  if (row.reason === 'expired') return 'It may not have arrived. Check here before you ask your agent for it again.'
  if (row.reason === 'refused' && row.cardKind)
    return "Your server doesn't know this kind of card yet. Update your server, then ask your agent to send it again."
  const why =
    row.reason === 'refused'
      ? 'Your server refused it.'
      : row.reason === 'unreadable'
        ? 'It could not be read back.'
        : 'It was too large to send.'
  return `${why} Ask your agent for it again if it still matters.`
}

/** An outbox row was given up on: the agent hears about it (the app and relay never will), and where it matters the owner. */
export function tellAgentOfDrop(ctx: BridgeContext, row: Dropped) {
  const why =
    row.reason === 'expired'
      ? `was undelivered for ${Math.max(1, Math.floor((row.ageMs ?? 0) / (24 * 3_600_000)))} days${row.attempts ? `, offered to the relay ${row.attempts} times` : ''}`
      : row.reason === 'refused'
        ? row.cardKind
          ? `was refused: the relay does not know the card kind "${row.cardKind}"`
          : 'was refused by the relay'
        : row.reason === 'unreadable'
          ? 'could not be read back from the queue'
          : 'is too large for the relay'
  const what = describe(ctx, row)
  // only a thread that still exists: a notice for a removed one would itself be refused
  const thread = what.thread && ctx.config.thread(what.thread) ? threadRef(ctx, what.thread) : defaultThreadRef(ctx)
  // A reply nothing will deliver must not stay in the Mac's history, where read_thread would treat it as said.
  if (what.replyId) {
    try {
      ctx.store.deleteMessage(what.replyId)
    } catch (e) {
      ctx.log.warn('dropped reply not removed from the history', { id: what.replyId, error: (e as Error).message })
    }
  }
  // A card the relay will never show must not stay pending here (it would count as waiting and later "expire"), nor
  // stay in the history where read_thread shows a card the owner never saw. Same as the refusal inside the tool call,
  // plus what the timer's expiry would clean up (permission, rule-ask, schedule, dialog and app cards).
  const cardId = row.type === 'card.create' ? what.cardId : undefined
  if (cardId) {
    const retire = ctx.expiry ? ctx.expiry.retire(cardId) : Promise.resolve(ctx.ledger.expire(cardId))
    void retire
      .then((retired) => {
        if (!retired) return // only if it was still waiting: a decided card keeps its row
        ctx.store.deleteMessage(`m_${cardId.slice(2)}`)
        // Unless the relay refused it, it may hold the card after all (its ack was lost): close it there too, or the app keeps
        // asking for an answer nothing waits on. A relay that never had the card takes the update and shows nothing.
        if (row.reason !== 'refused')
          ctx.transport
            .sendDurable(cardUpdateFrame(ctx.clock.now(), { card_id: cardId, state: 'expired', reason: 'expired' }))
            .catch((e) => ctx.log.warn('card.update not sent', { id: cardId, error: (e as Error).message }))
      })
      .catch((e) => ctx.log.warn('dropped card not retired', { id: cardId, error: (e as Error).message }))
  } else if (row.type === 'card.create') {
    // a damaged row an older build queued: which card it was cannot be told for sure, and a wrong guess would close a card the owner can see
    ctx.log.warn('dropped card not known; it stays pending until it expires', { id: row.id })
  }
  const then = row.cardKind ? 'Update the relay, then send it again if it matters.' : 'Send it again if it matters.'
  const text = `A ${row.type} you sent never reached the relay and was dropped (${why}). ${what.agent ? `${what.agent} ` : ''}${then}`
  void ctx
    .emit(
      systemNotification({ thread, text, ts: new Date(ctx.clock.now()).toISOString(), id: `outbox-drop-${row.id}` }),
    )
    .catch((e) => ctx.log.warn('outbox drop not told to the agent', { id: row.id, error: (e as Error).message }))
  if (what.owner)
    void postSystemNotice(ctx, `${what.owner.replace(/\.?$/, '.')} ${ownerWhy(row)}`, { thread }).catch((e) =>
      ctx.log.warn('outbox drop not shown to the owner', { id: row.id, error: (e as Error).message }),
    )
}

/** The line for a full disk, in the main chat. Not in the Mac's own history: that cannot be written then either. */
export function diskFullFrame(ctx: BridgeContext) {
  const now = ctx.clock.now()
  return replyFrame(now, {
    id: newId('m'),
    thread_id: defaultThreadRef(ctx).id,
    author: 'system',
    kind: 'text',
    text: say({
      mac: "Your Mac's disk is full. Free up some space, then try again.",
      linux: "Your computer's disk is full. Free up some space, then try again.",
    }),
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date(now).toISOString(),
  })
}
