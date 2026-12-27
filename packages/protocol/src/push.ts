import { z } from 'zod'
import { payloadHash } from './canonical.ts'
import { CardId, DeviceId, IsoTs, ownValue, ThreadId } from './ids.ts'
import { bindingFrom, type CardT, cardExpiryMs } from './models.ts'
import { NEW_MAC_TTL_MS } from './new-mac.ts'
import { clipUnits } from './untrusted.ts'
import {
  liveSessionWait,
  mainWaitThreadId,
  threadsWaitingWithoutCard,
  type WaitingThreadsInput,
} from './waiting-threads.ts'
import { NEEDS_YOU_UNTYPEABLE } from './worker-needs-you.ts'

// The action identifiers already understood by the phone.
export const CARD_PUSH_ACTIONS = { approve: 'TALOS_ACT_APPROVE', reply: 'TALOS_ACT_REPLY' } as const

export const PushPayload = z.object({
  web_push: z.literal(8030), // Declarative Web Push (iOS 18.4+); the SW path parses the same JSON
  notification: z.object({
    title: z.string().max(40), // agent name from config, e.g. "Talos"
    body: z.string().max(80), // fixed templates; a browser reply push may carry a short preview (push-words.ts)
    navigate: z.string().startsWith('/'), // in-scope deep link
    tag: z.string().max(64).optional(),
    /** Alert again even though a notification with this `tag` may still be showing (web push `renotify`). Only the card-expiry reminder sets it: it shares its card's tag. */
    renotify: z.boolean().optional(),
    app_badge: z.number().int().optional(),
    silent: z.literal(false),
  }),
  talos: z.object({
    v: z.literal(1),
    kind: z.enum(['reply', 'card', 'digest', 'voice_result', 'system']),
    thread_id: ThreadId.optional(),
    card_id: CardId.optional(),
    actions: z.array(z.enum(CARD_PUSH_ACTIONS)).optional(),
  }),
})
export type PushPayloadT = z.infer<typeof PushPayload>

export type PushTemplate =
  | 'reply' // New reply in {thread}; with an outcome, Done / Needs you / Failed in {thread}
  | 'needs_you' // Needs you in {thread}
  | 'overnight' // Overnight: {n} items
  | 'session_stopped' // {agent}'s Mac session stopped
  | 'device_pinned' // New device pinned
  | 'bridge_key' // Your bridge key may be in use somewhere else
  | 'bridge_takeover' // Another Mac took over your Talos bridge at {HH:MM}
  | 'new_mac' // A new Mac wants to take over {agent}: answered in the app, within ten minutes
  | 'agent_moved' // {agent} moved to a new Mac
  | 'sign_in' // New sign-in to Talos
  | 'sign_in_unproven' // A sign-in named a device without proving it holds the key
  | 'storage_full' // The relay's storage is nearly full
  | 'schedule_failed' // A scheduled job failed (never names the job; docs/SCHEDULES.md S2.2)
  | 'scheduler_stuck' // Your scheduler needs you
  // Health alarms; all navigate to /settings/health
  | 'mod_quiet' // {agent}'s mod stopped reporting
  | 'mac_back' // {agent}'s Mac is back
  | 'disk_low' // {agent}'s Mac disk is nearly full (docs/HEALTH.md)
  // Relay-sent: the relay drops what the Mac has not passed to the agent at 7 days; this is the day-6 warning. Not a Mac phrase.
  // Relay-sent: the relay told the phone a notification button worked, then the Mac refused it.
  | 'action_failed' // A tap on a notification did not go through
  | 'messages_waiting' // Messages for {agent}'s Mac will be dropped soon
  | 'pairing_waiting' // The same warning for messages the Mac cannot take until their device is paired with it (receipt `waiting`)
  // Never-miss (owner calls O2, O7): both are fixed text. Neither can carry a title, a name or a message.
  | 'card_expiring' // A card in {thread} is about to expire (sent once, about an hour before). A needs-you push for per-thread rules.
  | 'quiet_summary' // What the quiet window held back: "3 replies, 1 card waiting". Counts only.
  // A thread's session has waited on the owner (a dialog at the Mac, a usage limit, sign-in) longer than SESSION_WAIT_PUSH_MS:
  // once per wait. With `count` over 1 it is one push for several sessions that came due together. Fixed text only.
  | 'session_waiting' // A session in {thread} is waiting on you / {n} sessions are waiting on you
  // The agent changed, because the owner asked, a setting that decides which alerts reach him (notifications, the quiet window,
  // a thread's alerts, the default thread). Fixed text; it ignores the quiet window, the master switch and thread alerts, so a
  // change that silences him is never itself silenced.
  | 'settings_changed' // {agent} changed a setting that affects your alerts
  // A send the owner always allows went ahead without a card (always-allow.ts). Fixed text; it ignores the quiet window, the
  // master switch and thread alerts like settings_changed, so nothing is ever sent unseen.
  | 'sent_always_allowed' // {agent} sent something you always allow
  // A shell was opened on the Mac from one device (the bridge's own fixed notice, `ReplyFrame.shell_opened`). Fixed text; it ignores the quiet
  // window, the master switch and thread alerts like sent_always_allowed, and goes to every device but the one that opened the shell.
  | 'shell_opened' // A shell on your Mac was opened

/**
 * The bridge's fixed notice that a shell was opened (apps/bridge/src/term/wiring.ts): one line, in Main, written by the bridge itself.
 * The relay gives a reply the `shell_opened` treatment only when its text has exactly this shape (and its author is `system`).
 */
export const SHELL_OPENED_PREFIX = 'A shell on your Mac was opened from '
export const isShellOpenedText = (text: string): boolean =>
  text.startsWith(SHELL_OPENED_PREFIX) &&
  text.endsWith('.') &&
  !/[\r\n]/.test(text) &&
  text.length <= SHELL_OPENED_PREFIX.length + 81

const PUSH_TEMPLATE_FLAGS: Record<PushTemplate, true> = {
  reply: true,
  needs_you: true,
  overnight: true,
  session_stopped: true,
  device_pinned: true,
  bridge_key: true,
  bridge_takeover: true,
  new_mac: true,
  agent_moved: true,
  sign_in: true,
  sign_in_unproven: true,
  storage_full: true,
  schedule_failed: true,
  scheduler_stuck: true,
  mod_quiet: true,
  mac_back: true,
  disk_low: true,
  action_failed: true,
  messages_waiting: true,
  pairing_waiting: true,
  card_expiring: true,
  quiet_summary: true,
  session_waiting: true,
  settings_changed: true,
  sent_always_allowed: true,
  shell_opened: true,
}
/** Every push template, in one list. The record above fails to compile when a template is added to the type and not here. */
export const PUSH_TEMPLATES = Object.keys(PUSH_TEMPLATE_FLAGS) as PushTemplate[]

/** Templates that open Settings -> Health. `session_stopped` gets the same deep link. */
export const HEALTH_TEMPLATES = ['session_stopped', 'mod_quiet', 'mac_back', 'disk_low'] as const
/** Mac-side health templates: they respect the quiet window and are rate-limited. */
export const MAC_SIDE_HEALTH_TEMPLATES = ['session_stopped', 'mod_quiet', 'mac_back', 'disk_low'] as const

/**
 * What the relay wants to tell the owner. Deliberately has NO free-text field: message text, card titles, senders
 * and subjects cannot reach a push payload because there is nowhere to put them.
 */
export type PushIntent = {
  template: PushTemplate
  thread_id?: string
  card_id?: string
  /** Item count for `overnight`. */
  count?: number
  /** `quiet_summary` only: how many replies the quiet window held back. A number, never a name or text. */
  replies?: number
  /** `quiet_summary` only: how many cards are still waiting from the quiet window. A number, never a title. */
  cards?: number
  app_badge?: number
  /** A card's own expiry. It never reaches the payload; it only caps how long the transport keeps the push (`pushTtlSeconds`). */
  expires_at?: string
  /** `shell_opened` only: the device that opened the shell. Its pushes are left out. An id, never in a payload. */
  except_device?: string
  /** `bridge_takeover` only: when it happened, `HH:MM` in the owner's time zone. Anything else is left out of the text. */
  time?: string
  /**
   * `reply` only: how the agent's turn ended (`ReplyFrame.outcome`). It changes the verb of the fixed text ("Done in General")
   * and the start of the sealed body ("Done: ..."). Absent (an older bridge): today's words, "New reply in {thread}".
   */
  outcome?: ReplyOutcome
}

/** How a turn ended, as a push says it. A pending card is `needs_you`; an error, a refusal or a stuck agent is `failed`. */
export const REPLY_OUTCOMES = ['done', 'needs_you', 'failed'] as const
export type ReplyOutcome = (typeof REPLY_OUTCOMES)[number]
/** The word each outcome is told with, in the fixed text and at the start of the sealed body. */
export const REPLY_OUTCOME_WORDS: Record<ReplyOutcome, string> = {
  done: 'Done',
  needs_you: 'Needs you',
  failed: 'Failed',
}
/** The value when it is an outcome this build knows, else undefined (the caller then uses today's words). */
export function asReplyOutcome(v: unknown): ReplyOutcome | undefined {
  return typeof v === 'string' && (REPLY_OUTCOMES as readonly string[]).includes(v) ? (v as ReplyOutcome) : undefined
}
/** A reply's outcome, when it has one this build knows; any other template has none. */
export function replyOutcome(intent: Pick<PushIntent, 'template' | 'outcome'>): ReplyOutcome | undefined {
  return intent.template === 'reply' ? asReplyOutcome(intent.outcome) : undefined
}

/** The slice of AgentConfig that push needs. */
export type PushConfig = {
  agent: { name: string }
  notifications: { show_thread_names: 'fixed_only' | 'all' | 'none' }
  threads: ReadonlyArray<{ id: string; name: string; kind: 'fixed' | 'agent' | 'system' }>
}

function threadLabel(intent: PushIntent, config: PushConfig): string {
  const t = intent.thread_id ? config.threads.find((x) => x.id === intent.thread_id) : undefined
  if (!t) return 'a thread'
  const mode = config.notifications.show_thread_names
  // Agent-created thread names can carry content, so they show as "a thread" unless the owner chose 'all'.
  if (mode === 'all' || (mode === 'fixed_only' && t.kind !== 'agent')) return t.name
  return 'a thread'
}

export const MAC_ALERT_TAG = 'mac'
export const MAC_MESSAGES_TAG = 'mac-messages'
/** The question is worth nothing after ten minutes; that the agent moved is kept for a day. */
export const NEW_MAC_TAG = 'new-mac'
export const AGENT_MOVED_TAG = 'agent-moved'
/** One tag, so a summary that is sent again (a send that ran out of time may still arrive) replaces itself. */
export const QUIET_SUMMARY_TAG = 'quiet-summary'
/**
 * "Stopped" and "back" share one tag, so a phone that comes back online shows only the newer one. "Your messages have not reached…" has
 * its own: the Mac being back for a moment does not mean they arrived, and that warning is sent once.
 */
const MAC_ALERT_TAGS: Partial<Record<PushTemplate, string>> = {
  session_stopped: MAC_ALERT_TAG,
  mac_back: MAC_ALERT_TAG,
  messages_waiting: MAC_MESSAGES_TAG,
  new_mac: NEW_MAC_TAG,
  agent_moved: AGENT_MOVED_TAG,
}
/**
 * How long a push may wait for a device that is offline or asleep, and how urgently it is delivered. A card push is the
 * one that waits on the owner (`needs_you`, kind `card`): it goes out with high urgency and keeps for a day. Everything
 * else is a heads-up that is stale within the hour, except a reply (a newer one in its thread replaces it: they share a tag), a
 * digest (the overnight items, the wake-up summary after the quiet window) and the alerts that the Mac is gone, is back, or never got the owner's messages (MAC_ALERT_TAGS): each is sent once and settled,
 * so a phone that was offline when it went out (a flight) still gets it, for 12 hours. Both transports pick from the payload, so a template
 * cannot get one without the other. (How long a card itself lives is the owner's call, O2; this only keeps the push from dying first.)
 */
export const PUSH_TTL_S = { normal: 3600, card: 86_400, reply: 43_200, digest: 43_200 } as const
export function pushIsCard(p: Pick<PushPayloadT, 'talos'>): boolean {
  return p.talos.kind === 'card'
}
export function pushTtlSeconds(
  p: Pick<PushPayloadT, 'talos'> & { notification?: { tag?: string | undefined } },
  secondsLeft?: number,
): number {
  const tag = p.notification?.tag
  if (tag === NEW_MAC_TAG) return NEW_MAC_TTL_MS / 1000
  if (tag === AGENT_MOVED_TAG) return PUSH_TTL_S.card
  const digest = p.talos.kind === 'digest' || tag === MAC_ALERT_TAG || tag === MAC_MESSAGES_TAG
  const base = pushIsCard(p)
    ? PUSH_TTL_S.card
    : digest
      ? PUSH_TTL_S.digest
      : p.talos.kind === 'reply'
        ? PUSH_TTL_S.reply
        : PUSH_TTL_S.normal
  // A push must not outlive the card it is about: a phone that was out of signal for hours would otherwise get a
  // time-sensitive "Needs you" for a card that is long gone. Only a card push is capped; 0 means "now or never".
  if (!pushIsCard(p) || secondsLeft === undefined || !Number.isFinite(secondsLeft)) return base
  return Math.max(0, Math.min(base, Math.floor(secondsLeft)))
}
/** Seconds from `nowMs` until an ISO instant, or undefined when it is missing or unreadable. */
export function secondsUntil(iso: string | undefined, nowMs: number): number | undefined {
  if (!iso) return undefined
  const t = Date.parse(iso)
  return Number.isFinite(t) ? (t - nowMs) / 1000 : undefined
}
export function pushUrgency(
  p: Pick<PushPayloadT, 'talos'> & { notification?: { tag?: string | undefined } },
): 'high' | 'normal' {
  return pushIsCard(p) || p.notification?.tag === NEW_MAC_TAG ? 'high' : 'normal'
}

/** "3 replies, 1 card waiting". Counts only: the numbers are clamped to whole, non-negative values. */
export function quietSummaryBody(replies?: number, cards?: number): string {
  const n = (v: number | undefined) => Math.max(0, Math.trunc(Number(v ?? 0))) || 0
  const r = n(replies)
  const c = n(cards)
  const parts: string[] = []
  if (r > 0) parts.push(`${r} ${r === 1 ? 'reply' : 'replies'}`)
  if (c > 0) parts.push(`${c} ${c === 1 ? 'card' : 'cards'} waiting`)
  return parts.length > 0 ? parts.join(', ') : 'Nothing new'
}

/**
 * How a push is judged "needs you" for per-thread rules: the approval itself, its single expiry reminder, and a session that
 * waits on the owner.
 */
export function isNeedsYouTemplate(t: PushTemplate): boolean {
  return t === 'needs_you' || t === 'card_expiring' || t === 'session_waiting'
}

/** The same judgement for one push: a needs-you template, or a reply whose turn ended waiting on the owner (`outcome: needs_you`). */
export function isNeedsYouPush(intent: Pick<PushIntent, 'template' | 'outcome'>): boolean {
  return isNeedsYouTemplate(intent.template) || replyOutcome(intent) === 'needs_you'
}

/** The slice of a card the app badge looks at. */
export type BadgeCard = { state: string; expires_at: string; relay_expires_at?: string; thread_id: string }

/** A pending card whose render no longer matches the hash the Mac signed: the app never lets it be approved, so it is not counted. */
export function isAlteredCard(card: CardT): boolean {
  return card.state === 'pending' && payloadHash(bindingFrom(card)) !== card.payload_hash
}
// A full card (as the relay and the app hold it) can be checked; a bare slice cannot, and is counted as before.
function isFullCard(c: BadgeCard): c is CardT {
  const x = c as Partial<CardT>
  return typeof x.payload_hash === 'string' && Array.isArray(x.fields) && Array.isArray(x.attachments)
}
/** The slice of a thread the app badge looks at. */
export type BadgeThread = { id: string; archived?: boolean; notify?: string; kind?: string }

/**
 * The number on the app icon, on the relay (in each push) and on the phone and web app (between pushes). One function so
 * they cannot disagree: open (pending, unexpired) cards, plus the threads that wait on the owner without a card (Home's rule,
 * `threadsWaitingWithoutCard`), plus unread messages. A waiting thread is one thing to do: it counts 1 and its unread is not
 * added while it waits. Like a card it counts whatever its notify setting. What the owner snoozed on Home still counts, cards
 * and threads alike: a snooze is kept on that device only, so the relay cannot see it, and the app must give the relay's
 * number or the icon would jump at each push. Unread leaves out archived threads and threads
 * whose notifications are off. An open card counts whatever its thread's notify setting, because it waits on the owner; only a
 * card altered on the way is left out, as Needs you does. (A card pushed from an archived thread
 * must count.) (Owner call O21. To go back to open
 * cards only, make the `unread` sum below 0; nothing else needs to change.)
 */
export function badgeCount(
  s: {
    cards: ReadonlyArray<BadgeCard>
    unread: Readonly<Record<string, number>>
    threads: ReadonlyArray<BadgeThread>
  } & Pick<WaitingThreadsInput, 'statuses' | 'workers' | 'mac_online' | 'default_thread'>,
  nowMs: number,
): number {
  const quiet = new Set(s.threads.filter((t) => t.archived === true || t.notify === 'off').map((t) => t.id))
  const cards = s.cards.filter(
    (c) => c.state === 'pending' && cardExpiryMs(c) > nowMs && !(isFullCard(c) && isAlteredCard(c)),
  ).length
  const waiting = threadsWaitingWithoutCard(s, nowMs)
  // a stuck thread leaves the bell once it was opened, and the icon can't know that: a number would stay with nothing behind it
  for (const id of waiting)
    if (liveSessionWait(s, id)?.kind === NEEDS_YOU_UNTYPEABLE && ownValue(s.statuses ?? {}, id)?.state !== 'needs_you')
      waiting.delete(id)
  // an altered card is not counted above, so it must not cover Main's wait either (Home shows that wait)
  const unaltered = s.cards.filter((c) => !(isFullCard(c) && isAlteredCard(c)))
  const main = mainWaitThreadId({ ...s, cards: unaltered }, nowMs) // Main's own wait is one more thing to do, on the thread Main answers in (Home's row, #2165)
  if (main) waiting.add(main)
  let unread = 0
  // The Inbox is on no list (the owner, 2026-12-24): counted, its items would hold a number nobody can clear.
  if (s.default_thread !== 'inbox') quiet.add('inbox')
  for (const [id, n] of Object.entries(s.unread)) if (!quiet.has(id) && !waiting.has(id) && n > 0) unread += n
  return cards + waiting.size + unread
}

const MESSAGES_WAITING_ROOM = 80 - 'Your messages have not reached  yet. Wake its Mac today.'.length
/** A name shortened to `room` UTF-16 units with an ellipsis, so the fixed sentence after it is never cut. */
function fitName(name: string, room: number): string {
  return name.length <= room ? name : `${clipUnits(name, Math.max(0, room - 1))}…`
}

export function buildPushPayload(intent: PushIntent, config: PushConfig, openOnly = false): PushPayloadT {
  const agent = config.agent.name
  const thread = threadLabel(intent, config)
  const n = Math.max(0, Math.trunc(Number(intent.count ?? 0)))
  const outcome = replyOutcome(intent)
  const T = {
    reply: { body: outcome ? `${REPLY_OUTCOME_WORDS[outcome]} in ${thread}` : `New reply in ${thread}`, kind: 'reply' },
    needs_you: { body: `Needs you in ${thread}`, kind: 'card' },
    overnight: { body: `Overnight: ${n} ${n === 1 ? 'item' : 'items'}`, kind: 'digest' },
    session_stopped: { body: `${agent}'s Mac session stopped`, kind: 'system' },
    // Becomes 'New device connected' (as in the chat) once every Mac app accepts it; an older one shows "New activity" for it
    device_pinned: { body: 'New device pinned', kind: 'system' },
    bridge_key: { body: 'Your bridge key may be in use somewhere else', kind: 'system' },
    settings_changed: { body: `${agent} changed a setting that affects your alerts`, kind: 'system' },
    sent_always_allowed: { body: `${agent} sent something you always allow`, kind: 'system' },
    shell_opened: { body: 'A shell on your Mac was opened', kind: 'system' },
    bridge_takeover: {
      body:
        intent.time && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(intent.time)
          ? `Another Mac took over your Talos bridge at ${intent.time}`
          : 'Another Mac took over your Talos bridge',
      kind: 'system',
    },
    new_mac: { body: 'A new Mac wants to take over your agent', kind: 'system' },
    agent_moved: {
      body: 'Your agent moved to a new Mac. To remove a device: Settings, Account & devices',
      kind: 'system',
    },
    sign_in: { body: 'New sign-in to Talos', kind: 'system' },
    sign_in_unproven: { body: 'Sign-in on a device that did not prove its key', kind: 'system' },
    storage_full: { body: 'Relay storage is nearly full', kind: 'system' },
    schedule_failed: { body: 'A scheduled job failed', kind: 'system' },
    scheduler_stuck: { body: 'Your scheduler needs you', kind: 'system' },
    mod_quiet: { body: `${agent}'s mod stopped reporting`, kind: 'system' },
    mac_back: { body: `${agent}'s Mac is back`, kind: 'system' },
    disk_low: { body: `${agent}'s Mac disk is nearly full`, kind: 'system' },
    action_failed: { body: 'That tap did not go through. Open Talos to check.', kind: 'system' },
    messages_waiting: {
      body: `Your messages have not reached ${fitName(agent, MESSAGES_WAITING_ROOM)} yet. Wake its Mac today.`,
      kind: 'system',
    },
    pairing_waiting: {
      body: 'Messages are waiting for a device to be paired with your Mac. Pair it today.',
      kind: 'system',
    },
    card_expiring: { body: `A card in ${thread} expires soon`, kind: 'card' },
    quiet_summary: { body: quietSummaryBody(intent.replies, intent.cards), kind: 'digest' },
    session_waiting: {
      body: n > 1 ? `${n} sessions are waiting on you` : `A session in ${thread} is waiting on you`,
      // a needs-you push like a card: high urgency, and time-sensitive on iPhone (through a Focus mode; quiet hours still hold
      // it). No card id, so the phone offers Open, never Approve.
      kind: 'card',
    },
  } as const
  const entry = T[intent.template]
  const tid = intent.thread_id && ThreadId.safeParse(intent.thread_id).success ? intent.thread_id : undefined
  const cid = intent.card_id && CardId.safeParse(intent.card_id).success ? intent.card_id : undefined
  let navigate = '/'
  if (intent.template === 'schedule_failed' || intent.template === 'scheduler_stuck') navigate = '/schedules'
  else if ((HEALTH_TEMPLATES as readonly string[]).includes(intent.template)) navigate = '/settings/health'
  else if (intent.template === 'messages_waiting') navigate = '/settings/health'
  else if (intent.template === 'pairing_waiting') navigate = '/settings/account#devices'
  else if (intent.template === 'quiet_summary') navigate = '/'
  else if (intent.template === 'session_waiting' && n > 1) navigate = '/'
  else if (entry.kind === 'digest') navigate = '/t/inbox'
  else if (cid) navigate = `/card/${cid}`
  else if (tid) navigate = `/t/${tid}`
  const notification: PushPayloadT['notification'] = {
    title: agent.slice(0, 40),
    body: clipUnits(entry.body, 80),
    navigate,
    silent: false,
  }
  if (tid || cid) notification.tag = (cid ? `card:${cid}` : `thread:${tid}`).slice(0, 64)
  // The reminder shares its card's tag (so one card is one banner and a decided card clears it), and a notification that
  // replaces another with the same tag is silent unless it asks to renotify: the unseen first banner is the usual case.
  if (intent.template === 'card_expiring' && notification.tag) notification.renotify = true
  // A session's wait shares its thread's tag with the reply banner that usually came just before: it must still be heard.
  if (intent.template === 'session_waiting' && notification.tag) notification.renotify = true
  if (intent.template === 'quiet_summary') {
    notification.tag = QUIET_SUMMARY_TAG
    notification.renotify = true
  }
  const macTag = MAC_ALERT_TAGS[intent.template]
  if (macTag) {
    notification.tag = macTag
    notification.renotify = true // each one is news, also when it replaces another
  }
  if (intent.app_badge !== undefined) notification.app_badge = Math.trunc(intent.app_badge)
  const talos: PushPayloadT['talos'] = { v: 1, kind: entry.kind }
  if (tid) talos.thread_id = tid
  if (cid) talos.card_id = cid
  if (entry.kind === 'card' && cid) {
    const actions: NonNullable<PushPayloadT['talos']['actions']> = []
    if (!openOnly) actions.push(CARD_PUSH_ACTIONS.approve)
    if (tid) actions.push(CARD_PUSH_ACTIONS.reply)
    if (actions.length) talos.actions = actions
  }
  return { web_push: 8030, notification, talos }
}

// ---- Native push (APNs, IOS-SPEC WP-I5) -------------------------------------------------------------------------------

export const APNS_ENVS = ['sandbox', 'production'] as const
export type ApnsEnvT = (typeof APNS_ENVS)[number]
/** A device token as the shell reports it: lowercase hex, 32 bytes today (Apple may lengthen it). */
export const ApnsToken = z.string().regex(/^[0-9a-f]{64,200}$/)
/** A signed registration may be at most this far from the relay's clock (its nonce is remembered twice as long: `burnNonce` in the relay). */
export const APNS_REGISTRATION_SKEW_MS = 120_000

/**
 * What the app signs with its device key to register (or drop) its APNs token. Exact keys only: the signature covers
 * every field, `device_id` must be the session's pinned device, `ts` is fresh within two minutes and `nonce` is single
 * use. The relay never takes a token from an unsigned request.
 */
export const ApnsRegistration = z
  .strictObject({
    v: z.literal(1),
    type: z.literal('push.apns'),
    op: z.enum(['register', 'unregister']),
    device_id: DeviceId,
    token: ApnsToken.optional(),
    env: z.enum(APNS_ENVS).optional(),
    ts: IsoTs,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    osig: z.string().length(86),
  })
  .refine((r) => r.op === 'unregister' || (r.token !== undefined && r.env !== undefined), {
    message: 'register needs a token and an env',
  })
export type ApnsRegistrationT = z.infer<typeof ApnsRegistration>

/**
 * Why a push that should have carried the message text went as the fixed phrase. The first six are decided on the relay;
 * the last three are what the phone's notification extension may report (the page reads them through the TalosPush plugin:
 * `lastPlainReason`, see docs/IOS-PUSH.md). Settings has words for every one (features/pwa/plainPushWords.ts).
 */
export const RELAY_PLAIN_REASONS = [
  'no_grant', // this phone has text off, or never gave the relay a key
  'grant_expired', // the phone's key ran out
  'grant_bad', // the key the relay holds is not usable
  'seal_failed', // sealing the text failed
  'too_big', // the sealed copy was over what Apple takes
  'grant_changed', // the key changed or was checked again while the push was leaving
] as const
export const PHONE_PLAIN_REASONS = [
  'phone_no_key', // the extension has no key on this phone
  'phone_open_failed', // the extension could not open the sealed text
  'phone_timed_out', // the extension ran out of time
] as const
export const PLAIN_PUSH_REASONS = [...RELAY_PLAIN_REASONS, ...PHONE_PLAIN_REASONS] as const
export type PlainPushReasonT = (typeof PLAIN_PUSH_REASONS)[number]
export type RelayPlainReasonT = (typeof RELAY_PLAIN_REASONS)[number]
export type PhonePlainReasonT = (typeof PHONE_PLAIN_REASONS)[number]

/** How the latest message push to one phone left the relay: with its text (`rich`) or plain, and when. Latest only. */
export const PushLast = z.object({
  rich: z.boolean(),
  reason: z.enum(RELAY_PLAIN_REASONS).optional(),
  /** The seal's id when the push left sealed: the phone's own report (`phone_*`) names the seal it could not open. */
  id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{22}$/)
    .optional(),
  at: IsoTs,
})
export type PushLastT = z.infer<typeof PushLast>

/** `GET /api/push/apns`: the truth about native push, for Settings. Never a token, key or id of the key. */
export const ApnsStatus = z.object({
  /** The relay has a working APNs sender (all APNS_* variables present and the key parsed). */
  configured: z.boolean(),
  /** This session's device has a token registered. */
  registered: z.boolean(),
  /** How the last message push to this device left; absent before the first one. */
  last: PushLast.optional(),
})
export type ApnsStatusT = z.infer<typeof ApnsStatus>

/** The two notification categories the iPhone app registers. Open / Approve both open the app; Approve opens the card armed (its normal Approve flow, Face ID first for a high-risk card), neither approves by itself. */
export const APNS_CATEGORIES = { open: 'TALOS_OPEN', card: 'TALOS_CARD' } as const

/**
 * The APNs request body for a payload built by `buildPushPayload`. It carries nothing the web payload does not: the
 * fixed title and body, a badge count, a category and the opaque in-app path and ids. Message text, card titles, senders
 * and subjects have no path into it (property-tested).
 */
export function buildApnsBody(
  p: PushPayloadT,
  opts: { openOnly?: boolean } = {},
): {
  aps: {
    alert: { title: string; body: string }
    badge?: number
    sound: 'default'
    category: string
    'thread-id'?: string
    /** Cards only: breaks through Focus and Scheduled Summary. Needs the time-sensitive entitlement (AppPush.entitlements); without it iOS treats the push as `active`. */
    'interruption-level'?: 'time-sensitive'
  }
  talos: PushPayloadT['talos'] & { navigate: string }
} {
  const n = p.notification
  const aps: ReturnType<typeof buildApnsBody>['aps'] = {
    alert: { title: n.title, body: n.body },
    sound: 'default',
    // `openOnly`: a card the owner can only deny (a permission card with no Allow) is not offered an Approve button.
    category:
      p.talos.kind === 'card' && p.talos.card_id && !opts.openOnly ? APNS_CATEGORIES.card : APNS_CATEGORIES.open,
  }
  if (n.app_badge !== undefined) aps.badge = Math.max(0, n.app_badge)
  if (n.tag) aps['thread-id'] = n.tag
  if (pushIsCard(p)) aps['interruption-level'] = 'time-sensitive'
  const talos = { ...p.talos, navigate: n.navigate }
  if (opts.openOnly && talos.actions) talos.actions = talos.actions.filter((a) => a !== CARD_PUSH_ACTIONS.approve)
  return { aps, talos }
}
