// "Always allow" on the bridge (packages/protocol/src/always-allow.ts; owner ruling 2026-11-14: "always allow, allow, or deny
// ... just like it's in Claude Code"). Two halves:
//   - adding a kind: ONLY from the owner's own signed "Always allow" tap on one of the agent's cards of that kind (inbound-cards.ts,
//     after the signature and the ledger checks), or through config_propose when he asks in his own words (the settings table
//     row; the lock turns that into a card). Never from a share, an integration event, a hand-off or the agent's own call.
//   - using it: the agent's `card` call for an always-allowed kind is approved at once, read from config at that moment (a kind
//     removed a second ago is a card again). The owner sees it in the thread but is never buzzed for it (2026-11-15: "I got a lot
//     of allowed deploy stuff"): each pass is logged, the first in a 10-minute window per thread posts its own silent line, and
//     the later ones come as one silent line with a count when the window ends (the message store cannot edit a line).
import {
  type AgentConfigT,
  ALWAYS_KINDS,
  type AlwaysKind,
  alwaysAllowed,
  type CardBinding,
  type CardT,
  cardOffersAlways,
  isAlwaysKind,
  redact,
  settingsPath,
} from '@talos-app/protocol'
import type { LedgerRow } from './cards-ledger.ts'
import { type BridgeContext, postSystemNotice, threadRef } from './context.ts'
import { configSyncFrame } from './frames-out.ts'
import { OWNER_SPOKE_MS } from './trust.ts'

/** One and many, for a count ("2 pushes"). */
const COUNT_WORD: Record<AlwaysKind, readonly [string, string]> = {
  email: ['email', 'emails'],
  message: ['message', 'messages'],
  deploy: ['deploy', 'deploys'],
  publish: ['publish', 'publishes'],
  purchase: ['purchase', 'purchases'],
  push: ['push', 'pushes'],
  generic: ['approval', 'approvals'],
  schedule: ['schedule change', 'schedule changes'],
  config: ['settings change', 'settings changes'],
}
/** Passes within this long, in one thread, fold into one line. */
export const FOLD_WINDOW_MS = 10 * 60_000
const MAX_LISTED = 5
/** The durable record of every pass (history.sqlite kv): what ran, which rule, which kind, thread and time. Newest 500 kept. */
export const PASS_RECORD_PREFIX = 'always-allow-pass/'
const PASS_RECORD_KEEP = 500
let passSeq = 0
function recordPass(
  ctx: BridgeContext,
  c: { kind: AlwaysKind; title: string; thread_id: string; rule?: string },
): void {
  const at = ctx.clock.now()
  const rec = {
    at: new Date(at).toISOString(),
    kind: c.kind,
    thread: c.thread_id,
    rule: c.rule ?? null,
    what: c.title.slice(0, 2000),
  }
  try {
    const key = `${PASS_RECORD_PREFIX}${String(at).padStart(15, '0')}-${String(++passSeq).padStart(6, '0')}`
    ctx.store.kvSet(key, JSON.stringify(rec))
    const keys = ctx.store.kvKeys(PASS_RECORD_PREFIX)
    for (const k of keys.slice(0, Math.max(0, keys.length - PASS_RECORD_KEEP))) ctx.store.kvDelete(k)
  } catch (e) {
    ctx.log.warn('always-allow pass not recorded', { error: (e as Error).message })
  }
  // warn, not info: it survives a warn log level
  ctx.log.warn('always-allow pass', rec)
}
export const kindPlural = (k: AlwaysKind): string =>
  k === 'publish' ? 'publishing' : k === 'push' ? 'pushing code' : COUNT_WORD[k][1]
const STOP = `To stop: ${settingsPath('alwaysAllowed')}, or tell me to stop.`

/** The line in the thread for a send made without a card. */
export const sentWithoutCardText = (kind: AlwaysKind, title: string): string =>
  `Allowed without a card (you always allow ${kindPlural(kind)}): ${title.slice(0, 200)}. ${STOP}`

const SPOKEN = (thread: string) => `spoken:${thread}`
const TURN = (thread: string) => `handsfree.turn:${thread}` // stands while what was asked aloud there is worked on: since when
const OPEN = 'handsfree.open' // renewed every 10 seconds while a hands-free conversation is open
const HEARD = 'handsfree.word' // when the owner was last heard, or what was asked aloud was last seen to rest
/** How long after that an always-allowed action still needs a tap. */
const ALWAYS_WAITS_MS = 15 * 60_000
const ALOUD = (thread: string) => `handsfree.aloud:${thread}` // stands while the open conversation speaks the replies there
/** One that was not renewed for this long is over: the bridge stopped in the middle of it. */
const OPEN_MS = 60_000

type Spoken = Pick<BridgeContext, 'store' | 'clock'>

export function noteHeard(ctx: Spoken): void {
  ctx.store.kvSet(HEARD, String(ctx.clock.now()))
}
/** One left open by a bridge that stopped: keep its time, so the next conversation cannot take it away. */
export function keepLeftOpen(ctx: Spoken): void {
  const left = Number(ctx.store.kvGet(OPEN))
  if (left > Number(ctx.store.kvGet(HEARD) ?? 0)) ctx.store.kvSet(HEARD, String(left))
}
export function noteConversation(ctx: Spoken, open: boolean): void {
  if (open) ctx.store.kvSet(OPEN, String(ctx.clock.now()))
  else ctx.store.kvDelete(OPEN)
  if (!open) for (const key of ctx.store.kvKeys(ALOUD(''))) ctx.store.kvDelete(key)
}
/** Is the time under `key` at most `ms` old? A time ahead of the clock (it was set back) counts from now on. */
function within(ctx: Spoken, key: string, ms: number): boolean {
  const now = ctx.clock.now()
  const at = Number(ctx.store.kvGet(key) ?? Number.NaN)
  if (at > now) ctx.store.kvSet(key, String(now))
  return now - at <= ms
}
/** The open conversation speaks every reply in this chat from now on (handsfree/call.ts). */
export const noteAloud = (ctx: Spoken, thread: string): void => ctx.store.kvSet(ALOUD(thread), '1')
/** Does it? Then no reply there is made into audio as well. Once it has ended, they are again. */
export const spokenThere = (ctx: Spoken, thread: string): boolean =>
  ctx.store.kvGet(ALOUD(thread)) !== undefined && within(ctx, OPEN, OPEN_MS)
/** A session works on what was asked aloud in `thread`, until the live bridge sees it rest (handsfree/spoken-turns.ts). */
export function markSpokenTurn(ctx: Spoken, thread: string, on: boolean, since = ctx.clock.now()): void {
  if (!on) ctx.store.kvDelete(TURN(thread))
  else if (ctx.store.kvGet(TURN(thread)) === undefined) ctx.store.kvSet(TURN(thread), String(since))
}
/** Since when the mark stands. A time ahead of the clock (it was set back) says nothing: 0. */
export function spokenSince(ctx: Spoken, thread: string): number {
  const at = Number(ctx.store.kvGet(TURN(thread)))
  return at <= ctx.clock.now() ? at : 0
}
export const spokenTurns = (ctx: Pick<BridgeContext, 'store'>): string[] =>
  ctx.store.kvKeys(TURN('')).map((key) => key.slice(TURN('').length))

/** The owner's last words in this chat were spoken (inbound-messages.ts noteOwnerDevice). */
export function noteSpoken(ctx: Spoken, thread: string, id: string): void {
  ctx.store.kvSet(SPOKEN(thread), `${id} ${ctx.clock.now()}`)
  noteHeard(ctx)
}
/** At start: a chat spoken in less than 15 minutes ago is marked, so work that runs on through an update keeps its tap. */
export function markHeardLately(ctx: Spoken): void {
  for (const key of ctx.store.kvKeys(SPOKEN(''))) {
    const at = Number(ctx.store.kvGet(key)?.split(' ')[1])
    if (ctx.clock.now() - at <= ALWAYS_WAITS_MS) markSpokenTurn(ctx, key.slice(SPOKEN('').length), true, at)
  }
}

/**
 * For what counts as the owner ASKING (trust.ts): words spoken aloud are no ask, and this lasts as long as his words count as one, two
 * hours. Words in any chat count, for every caller: one session answers other chats, and work moves between them.
 */
export function spokenBlocksAsk(ctx: Spoken): boolean {
  return ctx.store
    .kvKeys(SPOKEN(''))
    .some((key) => ctx.clock.now() - Number(ctx.store.kvGet(key)?.split(' ')[1]) <= OWNER_SPOKE_MS)
}

/** What a `talos-app` command answers while `spokenBlocksAsk` holds. */
export const spokenRefusal = (name: string): string =>
  `talos-app ${name}: the owner spoke aloud, and spoken words do not ask for this. He can type it in a terminal.`

/**
 * For always-allowed actions: they wait for a tap while a hands-free conversation is open, while anything asked aloud is worked on,
 * however long that takes, and for 15 minutes after the last spoken word or after that work was seen to rest, for every caller.
 */
export function spokenBlocksAlways(ctx: Spoken): boolean {
  // an open conversation renews its time every 10 seconds, so the 15 minutes cover it
  const recent = [OPEN, HEARD].map((key) => within(ctx, key, ALWAYS_WAITS_MS))
  return recent.includes(true) || spokenTurns(ctx).length > 0
}

/** Is this kind always allowed right now? Reads the config file as it is now, never a copy. */
export function alwaysAllowedNow(
  ctx: Pick<BridgeContext, 'config' | 'store' | 'clock'>,
  kind: string,
): kind is AlwaysKind {
  if (spokenBlocksAlways(ctx)) return false
  if (!isAlwaysKind(kind)) return false
  ctx.config.refresh()
  return alwaysAllowed(ctx.config.config.always_allow, kind)
}

type Window = { held: Map<AlwaysKind, number>; titles: string[]; timer: unknown }
const windows = new WeakMap<BridgeContext, Map<string, Window>>()

const countText = (held: Map<AlwaysKind, number>): string =>
  ALWAYS_KINDS.filter((k) => held.has(k))
    .map((k) => {
      const n = held.get(k) ?? 0
      return `${n} ${COUNT_WORD[k][n === 1 ? 0 : 1]}`
    })
    .join(' and ')

/** Done as soon as the line is in the outbox (without one: when it is sent), so a slow relay holds up nothing it stands for. */
const post = (ctx: BridgeContext, thread: string, text: string) =>
  new Promise<void>((done) => {
    postSystemNotice(ctx, text, { thread: threadRef(ctx, thread), silent: true, onQueued: done })
      .catch((e) => ctx.log.warn('always-allow notice not posted', { error: (e as Error).message }))
      .then(done)
  })

/** Posts the passes held back in a window as one line, when the window ends. */
async function endWindow(ctx: BridgeContext, thread: string): Promise<void> {
  const map = windows.get(ctx)
  const w = map?.get(thread)
  if (!map || !w) return
  map.delete(thread)
  if (w.held.size === 0) return
  const shown = w.titles.slice(0, MAX_LISTED).map((t) => `- ${t.length > 80 ? `${t.slice(0, 79)}…` : t}`)
  const more = w.titles.length - shown.length
  await post(
    ctx,
    thread,
    `Also always allowed in the last 10 minutes: ${countText(w.held)}.\n${shown.join('\n')}${more > 0 ? `\nand ${more} more` : ''}\n${STOP}`,
  )
}

/**
 * The agent's card for an always-allowed kind: no card, one line in its thread with a push through quiet hours, and the words
 * the agent gets back (it goes ahead now).
 */
export async function allowWithoutCard(
  ctx: BridgeContext,
  c: Pick<CardT, 'kind' | 'title' | 'thread_id'> & { rule?: string },
): Promise<string> {
  const kind = c.kind as AlwaysKind
  // the command is stored, logged and listed in the thread: a credential in it (a -u user:pass, an ?api_key=) goes first
  const title = redact(c.title, { userHome: ctx.env.userHome, appHome: ctx.env.home })
  ctx.log.info('card skipped: always allowed', { kind, thread: c.thread_id })
  recordPass(ctx, { kind, title, thread_id: c.thread_id, ...(c.rule ? { rule: c.rule } : {}) })
  const map = windows.get(ctx) ?? new Map<string, Window>()
  windows.set(ctx, map)
  const open = map.get(c.thread_id)
  if (open) {
    // inside the window: held for the one line that closes it
    open.held.set(kind, (open.held.get(kind) ?? 0) + 1)
    open.titles.push(title)
  } else {
    const w: Window = { held: new Map(), titles: [], timer: undefined }
    w.timer = ctx.clock.setTimeout(() => void endWindow(ctx, c.thread_id), FOLD_WINDOW_MS)
    ;(w.timer as { unref?: () => void } | undefined)?.unref?.()
    map.set(c.thread_id, w)
    await post(ctx, c.thread_id, sentWithoutCardText(kind, title))
  }
  return `approved without a card: the owner always allows ${kindPlural(kind)}. Go ahead and do it now; the owner was told in the thread.`
}

/**
 * The owner's signed "Always allow" tap on an agent card of a send kind (inbound-cards.ts calls this only after the owner's
 * signature and the ledger checks passed for that card). Adds the kind once, syncs every app, and says so in the thread.
 */
export async function addFromOwnerTap(ctx: BridgeContext, kind: string, threadId: string): Promise<void> {
  if (!isAlwaysKind(kind)) return
  const now = ctx.clock.now()
  let changed = false
  const after: AgentConfigT = ctx.config.update((c) => {
    const list = c.always_allow ?? []
    if (list.some((e) => e.kind === kind && e.destination === null)) return c
    changed = true
    return { ...c, always_allow: [...list, { kind, destination: null, added_at: new Date(now).toISOString() }] }
  })
  if (!changed) return
  ctx.log.info('always allowed by the owner', { kind })
  await ctx.transport
    .sendDurable(configSyncFrame(now, after))
    .then(() => ctx.config.markSynced(after))
    .catch((e) => ctx.log.warn('config.sync not sent', { error: (e as Error).message }))
  await postSystemNotice(ctx, `Always allowed from now on: ${kindPlural(kind)}. ${STOP}`, {
    thread: threadRef(ctx, threadId),
    settingsChanged: true,
  }).catch(() => {})
}

/**
 * A card the bridge itself made (a schedule card) for a kind the owner always allows: approved at once, as his tap
 * would have, with no card shown. `apply` is the same handler his tap would call. False (and the card is left as it is) when
 * the kind is not granted, the card does not qualify, or the ledger refuses. `onApproved` runs as soon as the ledger takes the
 * approval, before anything is awaited.
 */
export async function passBridgeCard(
  ctx: BridgeContext,
  card: CardT,
  apply: (row: LedgerRow, approved: CardBinding) => void | Promise<void>,
  onApproved?: () => void,
): Promise<boolean> {
  if (!alwaysAllowedNow(ctx, card.kind) || !cardOffersAlways(card, ctx.config.config)) return false
  const nowMs = ctx.clock.now()
  // one write: a store that stops in between must not leave this card approved and the one it replaces still open to a tap
  const out = ctx.store.db.transaction(() => {
    const r = ctx.ledger.resolve(
      { card_id: card.id, action: 'primary', payload_hash: card.payload_hash, ts: new Date(nowMs).toISOString() },
      nowMs,
      { by: 'always_allow' },
    )
    if (r.ok && card.supersedes) ctx.ledger.supersede(card.supersedes)
    return r
  })()
  if (!out.ok) return false
  ctx.expiry?.cancel(card.id)
  onApproved?.()
  await allowWithoutCard(ctx, card)
  await apply(out.row, out.approved)
  return true
}
