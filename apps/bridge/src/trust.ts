// Trust mode on the bridge (docs/SECURITY.md "Trust mode"). The setting lives in config.json. The owner writes it: `talos-app trust on|off` at the Mac, or a signed
// config.patch from the app (the relay asks for the passkey on `on`); the agent never does; everything that relaxes a check asks `trustOn` here, so there is one place to look.
import { leadPostThreads, type MessageT, riskForTrust, trustOn } from '@talos-app/protocol'
import { carriesJobPost } from './clock-meta.ts'
import { type BridgeContext, postSystemNotice } from './context.ts'
import { isShareOnly } from './share-only.ts'
import { anyLeadSpokeSince, leadSpokeSince } from './worker/handoff.ts'

/** The one sentence the agent is given while the owner keeps "Lock Talos settings" on. */
export const SETTINGS_LOCKED =
  "Talos settings are locked, so I can't change them myself; the owner can unlock them in Settings."

/**
 * How long the owner's words count as "they just asked for this": two hours (owner ruling 2026-11-14: he should
 * not have to repeat himself), cut short by untrusted text arriving after them (see `ownerAskedIn`).
 */
export const OWNER_SPOKE_MS = 2 * 3600_000

const SEEN_KEY = 'trust_mode_seen'
const OUTSIDE_PREFIX = 'outside_text_at:'
const OUTSIDE_KEY = (thread: string) => `${OUTSIDE_PREFIX}${thread}`

/** Kinds that carry words the owner did not write, though their trust is not `external`: see `noteOutsideText`. */
const OUTSIDE_KINDS = new Set(['wake', 'fleet', 'job_failed'])

/**
 * Records that outside text (`trust=external`: a hook event or digest, a share, an app's message or tool call, an integration
 * event, a call's tail) reached the agent in a thread: from then on the owner's earlier words there no longer count as his ask.
 * A `wake_me` note firing (`kind=wake`) counts the same way: it is the agent's own earlier words, which may carry what it read,
 * and the turn it starts is the agent's, not an answer to the owner. A failed job's report (`kind=job_failed`) too,
 * and a run that brings the notes of the job's earlier runs (`job_memory`). So does a scheduled job's post that comes with the owner's message
 * (clock-meta.ts): it can quote a mail, so his next message is the first one that counts as his ask again. Called for every notification the bridge emits; the
 * agent's own replies are never emitted, so they never count. A page the owner shares is noted where it arrives (`noteSharedPage`).
 */
export function noteOutsideText(ctx: Pick<BridgeContext, 'store' | 'clock'>, n: { meta: Record<string, string> }) {
  const thread = n.meta.thread_id
  // a fleet message is another machine's session talking (peer/fleet-arrival.ts): its words may carry what it read
  const job = carriesJobPost(n.meta)
  const outside = n.meta.trust === 'external' || OUTSIDE_KINDS.has(n.meta.kind ?? '') || n.meta.job_memory === 'true'
  if ((!outside && !job) || !thread) return
  try {
    // a phone's clock may run ahead: the message that carries the post never counts as sent after it
    const sent = job ? Date.parse(n.meta.ts ?? '') || 0 : 0
    ctx.store.kvSet(OUTSIDE_KEY(thread), String(Math.max(ctx.clock.now(), sent)))
  } catch {
    // a store that refuses the write: the ask is judged on the rows alone, as before
  }
}

/**
 * The owner shared a page in `thread`: its text is outside text, so what he asked before it no longer counts. With words of his own
 * (`typed`) the message is itself his ask, so the mark stands just before it. `sentAt` is the phone's time of the message, `gotAt` when
 * it was received. The earlier of the two is used, so the mark is never after anything he writes later, by either clock.
 */
export function noteSharedPage(
  ctx: Pick<BridgeContext, 'store'>,
  thread: string,
  a: { typed: boolean; sentAt: number; gotAt: number },
) {
  const at = (Number.isFinite(a.sentAt) ? Math.min(a.sentAt, a.gotAt) : a.gotAt) - (a.typed ? 1 : 0)
  try {
    if (!((outsideTextAt(ctx, thread) ?? 0) >= at)) ctx.store.kvSet(OUTSIDE_KEY(thread), String(at))
  } catch {
    // a store that refuses the write: the ask is judged on the rows alone, as before
  }
}

/** What the owner himself typed or sent: anything else in a history (a share, an app, a hand-off, an agent's answer) may carry outside text. */
const ownersOwn = (m: MessageT) => m.author === 'owner' && m.via !== 'share' && m.share_content === undefined

/**
 * A thread's session read `rows` of a thread that is not its own (one the owner linked). They are another session's words and
 * what that one read, so they count as a hand-off from it does: outside text, in every thread this session answers. Throws when that
 * can't be recorded, so the rows are not handed over.
 */
export function noteLinkedRead(
  ctx: Pick<BridgeContext, 'store' | 'clock' | 'config'>,
  own: string,
  rows: readonly MessageT[],
) {
  if (rows.every(ownersOwn)) return
  const now = String(ctx.clock.now())
  for (const t of new Set([own, ...leadPostThreads(ctx.config.config, own)])) ctx.store.kvSet(OUTSIDE_KEY(t), now)
}
const LOCK_SEEN_KEY = 'settings_lock_seen'

/**
 * The passkey rule for a card this bridge mints. Off: `requested` goes through untouched (a bad value still fails the
 * card schema as before). On: only a `purchase` card is high.
 */
export function mintRisk<T>(config: Parameters<typeof trustOn>[0], kind: string, requested: T): T | 'low' | 'high' {
  return trustOn(config) ? riskForTrust(true, kind, 'low') : requested
}

/**
 * True when the owner (not a share) spoke in `threadId` in the last two hours, and no untrusted text arrived in THIS thread
 * after his words: no share here, and no hand-off from this thread's lead (its words may carry what it read). A share or a
 * hand-off in another thread does not wipe a request he just made here (Pantheon, 2026-11-14: that was the "you haven't
 * asked" friction, and outside text reaches the agent wrapped as data wherever it lands); main's own TASK to a lead is not
 * outside text at all. This is a label-level check, not a guard: it cannot see
 * text the agent read for itself (a web page, a file). That is covered by outside text reaching the agent wrapped as data, and
 * by every change made this way being told to the owner at once with how to undo it.
 */
export function ownerAskedIn(ctx: Pick<BridgeContext, 'store' | 'clock' | 'config'>, threadId: string): boolean {
  return ownerAskedAt(ctx, threadId) !== undefined
}

/** When outside text last reached the agent in `thread` (noteOutsideText), or undefined. */
export function outsideTextAt(ctx: Pick<BridgeContext, 'store'>, thread: string): number | undefined {
  const t = Number(ctx.store.kvGet(OUTSIDE_KEY(thread)))
  return Number.isFinite(t) ? t : undefined
}

/**
 * True when nothing but the owner has reached Main since `askedAt`: no thread's lead handed Main anything, and no outside text
 * (`noteOutsideText`) reached the agent in ANY thread. For a change that must not be made on the strength of text the agent may have
 * read anywhere (config_propose opening the thread fence, `permission_mode` going to Auto or Bypass all): the thread the agent names
 * is its own choice, so the quiet is judged across all of them.
 */
export function quietSince(ctx: Pick<BridgeContext, 'store' | 'clock' | 'config'>, askedAt: number): boolean {
  return (
    !anyLeadSpokeSince(ctx.store.db, askedAt, ctx.clock.now()) &&
    // every thread that ever had outside text, not only the ones in the config: a deleted thread's mark stays (thread-forget.ts), so
    // deleting a thread cannot shorten the quiet
    !ctx.store.kvKeys(OUTSIDE_PREFIX).some((k) => Number(ctx.store.kvGet(k)) >= askedAt)
  )
}

/** `ownerAskedIn` for `threadId`, and `quietSince` his words. */
export function ownerAskedQuietly(ctx: Pick<BridgeContext, 'store' | 'clock' | 'config'>, threadId: string): boolean {
  const at = ownerAskedAt(ctx, threadId)
  return at !== undefined && quietSince(ctx, at)
}

/** `ownerAskedIn`, giving the time (ms) of his words when every check passes, else undefined. */
export function ownerAskedAt(
  ctx: Pick<BridgeContext, 'store' | 'clock' | 'config'>,
  threadId: string,
): number | undefined {
  const now = ctx.clock.now()
  const rows = ctx.store.ownerRowsSince(new Date(now - OWNER_SPOKE_MS).toISOString(), 200)
  let spoke = Number.NEGATIVE_INFINITY
  for (const m of rows) {
    if (m.thread_id !== threadId || isShareOnly(m)) continue
    const t = Date.parse(m.created_at)
    if (now - t < OWNER_SPOKE_MS && t > spoke) spoke = t
  }
  if (spoke === Number.NEGATIVE_INFINITY) return undefined
  // this thread's lead talking to main after the owner's words is another session's text, not the owner: it cancels them
  if (leadSpokeSince(ctx.store.db, threadId, spoke, now)) return undefined
  // and so does any outside text that reached the agent in this thread after them (noteOutsideText)
  const outside = Number(ctx.store.kvGet(OUTSIDE_KEY(threadId)))
  if (Number.isFinite(outside) && outside >= spoke) return undefined
  return rows.some((m) => m.thread_id === threadId && isShareOnly(m) && Date.parse(m.created_at) > spoke)
    ? undefined
    : spoke
}

/**
 * The thread the owner spoke in most recently (a share is not the owner speaking), within the same half hour, or undefined. A tool
 * the agent calls with no thread of its own (`create_thread`) asks in that thread, not always in the default one.
 */
export function lastOwnerThread(ctx: Pick<BridgeContext, 'store' | 'clock' | 'config'>): string | undefined {
  const now = ctx.clock.now()
  let best: { at: number; thread: string } | undefined
  for (const m of ctx.store.ownerRowsSince(new Date(now - OWNER_SPOKE_MS).toISOString(), 200)) {
    if (isShareOnly(m) || !ctx.config.thread(m.thread_id) || ctx.config.thread(m.thread_id)?.archived) continue
    const at = Date.parse(m.created_at)
    if (now - at < OWNER_SPOKE_MS && (!best || at > best.at)) best = { at, thread: m.thread_id }
  }
  return best?.thread
}

/**
 * Says so in the default thread when trust mode is not what the owner was last told: a flip while the bridge ran, or one
 * made while it was down. The agent runs as the same user, so its shell can still edit the file; this note, which the owner
 * sees whether the flip came from the app, the Mac's shell or a file edit, is how the owner finds out.
 */
/**
 * Like `noteTrustFlip`, for "Lock Talos settings": the owner is told when it changes, whatever changed it (the app, the agent
 * when he asked, or a hand edit of config.json the agent's shell could make). No new rule, only the notice.
 */
export async function noteLockFlip(ctx: BridgeContext): Promise<boolean> {
  if (ctx.mode !== 'live' || ctx.worker) return false
  const on = ctx.config.config.settings_lock === true
  const seen = ctx.store.kvGet(LOCK_SEEN_KEY)
  if (seen === undefined) {
    ctx.store.kvSet(LOCK_SEEN_KEY, on ? 'on' : 'off') // the first start knows nothing earlier: no notice
    return false
  }
  if (on === (seen === 'on')) return false
  ctx.store.kvSet(LOCK_SEEN_KEY, on ? 'on' : 'off')
  await postSystemNotice(
    ctx,
    on
      ? 'Lock Talos settings is on: your agent proposes setting changes on a card and changes nothing itself. Turn it off in Settings.'
      : 'Lock Talos settings is off: when you ask your agent to change a setting, it makes the change and tells you how to undo it.',
    { toAgent: true },
  )
  return true
}

/**
 * Like `noteLockFlip`, for the developer thread fence (protocol dev.ts): the owner is told in the default thread when it changes,
 * whatever changed it (Settings → Advanced → Developer safeguards, the agent when the owner asked, a card, a hand edit of config.json). It takes effect at each
 * thread session's next start, and the line says so.
 */
export async function noteFenceFlip(ctx: BridgeContext): Promise<boolean> {
  if (ctx.mode !== 'live' || ctx.worker) return false
  const on = ctx.config.config.dev?.thread_fence !== false
  const seen = ctx.store.kvGet(FENCE_SEEN_KEY)
  if (seen === undefined) {
    ctx.store.kvSet(FENCE_SEEN_KEY, on ? 'on' : 'off') // the first start knows nothing earlier: no notice
    return false
  }
  if (on === (seen === 'on')) return false
  ctx.store.kvSet(FENCE_SEEN_KEY, on ? 'on' : 'off')
  await postSystemNotice(ctx, on ? FENCE_ON_TEXT : FENCE_OFF_TEXT, { toAgent: true })
  return true
}
export const FENCE_OFF_TEXT =
  "Thread fence off (Settings → Advanced → Developer safeguards): a thread's own session and its sub-agents get the same access the main session has, the Talos home included, from their next start. Turn it back on there."
export const FENCE_ON_TEXT =
  "Thread fence on: a thread's own session and its sub-agents are kept out of the Talos home again, from their next start."
const FENCE_SEEN_KEY = 'dev_thread_fence_seen'

/** What the owner reads when trust mode ("Fewer questions" on screen) goes on and off; the agent gets the fuller texts below. */
const TRUST_ON_SHOWN =
  'Fewer questions is on. After your agent restarts, it does most of what you ask without a card. It still asks before it sends or posts in your name, spends money or deletes for good. To turn this off: Settings → Privacy & sharing → Approvals.'
const TRUST_OFF_SHOWN = 'Fewer questions is off. After your agent restarts, it asks you with cards as before.'

/**
 * What the agent is told when trust mode goes on. It says only what holds: the agent reads the looser card rules after its next
 * restart, and Claude Code's own permission prompts are not touched (docs/SECURITY.md "Trust mode"), so under Ask me each tool still asks.
 */
export const TRUST_ON_TEXT =
  "Fewer questions (trust mode) is on. After your agent's next restart, your own messages run without a card or passkey unless they send as you, spend money or delete for good. It does not change Claude Code's own permission prompts: with Settings › Permissions on Ask me, you are still asked before each tool. Turn it off in the app (Settings) or with: talos-app trust off"

export async function noteTrustFlip(ctx: BridgeContext): Promise<boolean> {
  if (ctx.mode !== 'live' || ctx.worker) return false
  const on = trustOn(ctx.config.config)
  const seen = ctx.store.kvGet(SEEN_KEY) === 'on'
  if (on === seen) return false
  ctx.store.kvSet(SEEN_KEY, on ? 'on' : 'off')
  await postSystemNotice(ctx, on ? TRUST_ON_SHOWN : TRUST_OFF_SHOWN, {
    toAgent: true,
    agentText: on
      ? TRUST_ON_TEXT
      : 'Fewer questions (trust mode) is off. Cards and passkey steps are back to the standard rules.',
  })
  return true
}
