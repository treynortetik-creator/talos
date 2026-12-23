// A card that replaces another: once the new one is on its way, the old one is closed. When the Mac's database stops taking
// writes in between, the new card is out already, so the failed write is not the agent's error (it would post the card again).
// The old card is closed as soon as the database can be written, also after a restart: the outbox row of the new card and the
// `card_closing:` marker beside it say so.
import { type CardT, type Frame, isAgentCardKind } from '@talos-app/protocol'
import type { LedgerRow } from './cards-ledger.ts'
import type { BridgeContext } from './context.ts'
import { cardUpdateFrame } from './frames-out.ts'
import { type DurableResult, OutboxEnqueueError } from './transport.ts'

/** `card_closing:<new card>` = the card to close once the new one is accepted. Written only beside an outbox row of the new card. */
const CLOSING_PREFIX = 'card_closing:'
const RETRY_MS = 10_000

/** What is still to be written for a card: close the one it replaced, or (`refused`) retire the card itself. */
type Owed = { replaces: string } | 'refused'
const owedBy = new WeakMap<BridgeContext, Map<string, Owed>>()
const timers = new WeakMap<BridgeContext, unknown>()

function owedOf(ctx: BridgeContext): Map<string, Owed> {
  const m = owedBy.get(ctx) ?? new Map<string, Owed>()
  owedBy.set(ctx, m)
  return m
}

function owe(ctx: BridgeContext, id: string, what: Owed, e: unknown) {
  const owed = owedOf(ctx)
  if (!owed.has(id))
    ctx.log.warn(what === 'refused' ? 'refused card not retired yet' : 'replaced card not closed yet', {
      id,
      error: (e as Error).message,
    })
  owed.set(id, what)
  // the live bridge tries again at every poll (CardExpiry.sync); a thread session has no poll
  if (ctx.expiry || timers.has(ctx)) return
  const timer = ctx.clock.setTimeout(() => {
    timers.delete(ctx)
    if (!ctx.closing) settleReplaced(ctx)
  }, RETRY_MS)
  ;(timer as { unref?: () => void } | undefined)?.unref?.()
  timers.set(ctx, timer)
}

/**
 * Cards the live bridge has queued a `superseded` for. A thread session and the live bridge both close the card the session
 * replaced, and only the first of them is to tell the app. Lost at a restart: the app then hears the same thing twice.
 */
const toldBy = new WeakMap<BridgeContext, Set<string>>()
const TOLD_KEPT = 500

/** The live bridge queued `superseded` for this card, its own or one a thread session sent through it. */
export function noteSupersededTold(ctx: BridgeContext, id: string) {
  const told = toldBy.get(ctx) ?? new Set<string>()
  toldBy.set(ctx, told)
  told.add(id)
  if (told.size > TOLD_KEPT) told.delete(told.values().next().value as string)
}
export const supersededTold = (ctx: BridgeContext, id: string): boolean => toldBy.get(ctx)?.has(id) === true

/**
 * The card that a thread session's new card replaces, for the live bridge that sends it: only what the session's own tools may
 * replace, read from the ledger and not taken from the frame. None when there is nothing left to close or to tell.
 */
export function replacedInLedger(ctx: BridgeContext, card: CardT): string | undefined {
  const next = ctx.ledger.get(card.id)
  const old = card.supersedes === undefined ? undefined : ctx.ledger.get(card.supersedes)
  if (!next || !old || old.id === next.id || old.thread_id !== next.thread_id || old.actor !== next.actor)
    return undefined
  const own = (row: LedgerRow) =>
    row.actor === 'agent'
      ? isAgentCardKind(row.binding.kind)
      : row.binding.kind === 'schedule' && ctx.schedules?.cardProposer(row.id) === ctx.schedules?.cardProposer(next.id)
  if (!own(old) || !own(next)) return undefined
  // superseded already: the owner decided the old card first, and the app is to hear that of the new one
  return old.state === 'pending' || next.state === 'superseded' ? old.id : undefined
}

/** New cards this process is sending right now. Until the send returns, a tap on the old card still counts (CardLedger.resolve). */
const sending = new Set<string>()

/**
 * Sends a new card and notes the pending card it replaces (none: a plain send). The marker is written only when the frame is in
 * the outbox: without that row nothing could tell, after a restart, whether the new card ever went out.
 */
export async function sendCard(
  ctx: BridgeContext,
  frame: Extract<Frame, { type: 'card.create' }>,
  replaces: string | undefined,
): Promise<DurableResult> {
  const { id } = frame.card
  sending.add(id)
  try {
    const sent = ctx.transport.sendDurable(frame) // its outbox row is written before this returns
    if (replaces !== undefined) {
      try {
        if (ctx.store.outboxGet(frame.id)) ctx.store.kvSet(`${CLOSING_PREFIX}${id}`, replaces)
      } catch (e) {
        ctx.log.warn('card replacement not noted', { id, error: (e as Error).message })
      }
    }
    return await sent
  } finally {
    sending.delete(id)
  }
}

/**
 * The new card `id` was sent or queued: close the one it replaces and tell the app. When the owner decided the old card first, the
 * new one is already superseded, and that is what the app is told. Never throws.
 */
export function closeReplaced(ctx: BridgeContext, id: string, replaces: string) {
  try {
    const { ledger } = ctx
    ledger.supersede(replaces)
    owedOf(ctx).delete(id)
    let told = true
    for (const card of [replaces, id]) {
      if (supersededTold(ctx, card)) continue
      const gone = ledger.get(card)
      if (gone?.state !== 'superseded') continue
      ctx.expiry?.cancel(card)
      if (gone.actor === 'bridge') ctx.schedules?.forgetCard(card)
      const update = cardUpdateFrame(ctx.clock.now(), { card_id: card, state: 'superseded', reason: 'superseded' })
      ctx.transport.sendDurable(update).catch((e) => {
        if (e instanceof OutboxEnqueueError) owe(ctx, id, { replaces }, e)
        else ctx.log.warn('card.update not sent', { error: (e as Error).message })
      })
      if (ctx.store.outboxGet(update.id)) noteSupersededTold(ctx, card)
      else told = false
    }
    // an update that could not be queued keeps the marker, so a restart still tells the app
    if (told) ctx.store.kvDelete(`${CLOSING_PREFIX}${id}`)
  } catch (e) {
    owe(ctx, id, { replaces }, e)
  }
}

/**
 * The relay will never show card `id`: it is retired, and the one it was to replace stays. True when this call retired it. When
 * the store cannot be written it throws, and the card is remembered as refused: forgotten, it would look accepted at the next
 * poll (its outbox row is gone) and the old card would be closed for it.
 */
export function refuseCard(ctx: BridgeContext, id: string): boolean {
  try {
    const retired = ctx.store.db.transaction(() => {
      ctx.store.kvDelete(`${CLOSING_PREFIX}${id}`)
      return ctx.ledger.expire(id)
    })()
    owedOf(ctx).delete(id)
    return retired
  } catch (e) {
    owe(ctx, id, 'refused', e)
    throw e
  }
}

/** `refuseCard` for a caller that is about to report the refusal: a store error must not take the refusal's place. */
export function refuseCardLater(ctx: BridgeContext, id: string) {
  ctx.expiry?.cancel(id)
  try {
    refuseCard(ctx, id)
  } catch {
    // logged, and tried again
  }
}

/**
 * The relay refused the frame `ref`. Its marker goes before its outbox row does: a restart between the two must not find a marker
 * without a row, which reads as an accepted card. Never throws: a store that cannot be written keeps the row as well.
 */
export function dropClosingMarker(ctx: BridgeContext, ref: string) {
  try {
    const row = ctx.store.outboxGet(ref)
    if (row?.type !== 'card.create') return
    for (const key of ctx.store.kvKeys(CLOSING_PREFIX))
      if (isFrameOf(row.json, key.slice(CLOSING_PREFIX.length))) ctx.store.kvDelete(key)
  } catch (e) {
    ctx.log.warn('refused card replacement not cleared', { ref, error: (e as Error).message })
  }
}
const isFrameOf = (json: string, card: string) => json.includes(`"id":"${card}"`)

/** Retires a refused card with all that `CardExpiry.retire` cleans up, and takes it out of the history the agent reads. */
function retireRefused(ctx: BridgeContext, id: string) {
  if (!ctx.expiry) return refuseCardLater(ctx, id)
  ctx.expiry
    .retire(id)
    .then((retired) => {
      if (retired) ctx.store.deleteMessage(`m_${id.slice(2)}`)
    })
    .catch((e) => ctx.log.warn('refused card not retired', { id, error: (e as Error).message }))
}

/** Finishes what a store that could not be written left open. Never throws. */
export function settleReplaced(ctx: BridgeContext) {
  try {
    const todo = new Map(owedOf(ctx))
    const noted = new Set<string>()
    // only the live bridge reads the markers: another process may be in the middle of its own send
    if (ctx.expiry)
      for (const key of ctx.store.kvKeys(CLOSING_PREFIX)) {
        const id = key.slice(CLOSING_PREFIX.length)
        const replaces = ctx.store.kvGet(key)
        noted.add(id)
        if (replaces && !todo.has(id)) todo.set(id, { replaces })
      }
    if (todo.size === 0) return
    const waiting = ctx.store.outboxList().filter((row) => row.type === 'card.create')
    for (const [id, what] of todo) {
      if (sending.has(id)) continue
      if (what === 'refused') {
        retireRefused(ctx, id)
        continue
      }
      // still queued: the relay may refuse it yet, and then the old card must stay
      if (waiting.some((row) => isFrameOf(row.json, id))) {
        if (!ctx.expiry) owe(ctx, id, what, new Error('still queued'))
        continue
      }
      const row = ctx.ledger.get(id)
      // a thread session's card that the live bridge retired as refused: closed before its time ran out
      if (!noted.has(id) && row?.state === 'expired' && ctx.clock.now() < Date.parse(row.expires_at))
        owedOf(ctx).delete(id)
      else closeReplaced(ctx, id, what.replaces)
    }
  } catch (e) {
    ctx.log.warn('replaced cards not settled', { error: (e as Error).message })
  }
}
