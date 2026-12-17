// The one Slack call that posts a reply (#1812): `chat.postMessage` with the bot's token. The token is a parameter of the ONE function
// below and goes into the Authorization header only: never into a thrown error, a log line or an answer. Slack's answers are mapped by
// their `error` code to the fixed sentences here, and a failed fetch is mapped by class (no message text from either is ever kept).
//
// Retries: `chat.postMessage` has no idempotency key, so only a refusal that provably sent nothing (Slack's rate limit) is tried again,
// once, after Retry-After when that is 30 s or less. A timeout, a network error or a 5xx may have posted: "may not have been sent",
// never a second try.
import type { Clock } from './clock.ts'
import type { Logger } from './log.ts'
import type { FetchFn } from './relay-http.ts'

export const SLACK_POST_URL = 'https://slack.com/api/chat.postMessage'
/** The longest reply text. */
export const REPLY_TEXT_MAX = 4000
const POST_TIMEOUT_MS = 15_000
const RETRY_AFTER_MAX_S = 30

/** The only words a reply's failure is told in. */
export const REPLY_SENTENCES = {
  removed: 'This Slack connection was removed.',
  paused: 'This Slack connection is paused. Resume it before replying.',
  notLearned: 'This connection has not learned its bot yet. Someone has to message the bot once first.',
  noToken:
    'No bot token is saved on this computer for that connection, so nothing was sent. The owner can add one in Settings.',
  invalid:
    'The Slack token for this connection stopped working, or no longer fits the bot, so nothing was sent. The owner needs to save a new one.',
  otherBot:
    'That message was for a different bot or workspace than the one the saved token belongs to, so nothing was sent.',
  busy: 'Slack is busy right now, so nothing was sent. Try again later.',
  maybe: 'It may not have been sent: Slack did not answer in time. Check with the owner before sending it again.',
  cannotPost: "Slack won't let the bot post there (it may have been removed from the channel), so nothing was sent.",
  badText: 'The reply text is empty or too long for Slack (4,000 characters at most), so nothing was sent.',
  threadGone: 'The thread this reply belongs to is gone, so nothing was sent.',
  switchOff: 'The owner turned off replying without asking, so nothing was sent.',
  refused: 'Slack did not accept the message, so nothing was sent.',
  unreachable: 'Slack could not be reached, so nothing was sent.',
} as const

export type PostOutcome =
  | { kind: 'sent' }
  | { kind: 'not_sent'; say: string; revoked?: true }
  | { kind: 'maybe'; say: string }

export type Post = { channel: string; thread_ts?: string | undefined; text: string }

const REVOKED = new Set(['invalid_auth', 'token_revoked', 'account_inactive'])
const CANNOT_POST = new Set([
  'channel_not_found',
  'not_in_channel',
  'is_archived',
  'restricted_action',
  'access_denied',
  'no_permission',
  'missing_scope',
  'team_access_not_granted',
  'cannot_reply_to_message',
])
const BAD_TEXT = new Set(['msg_too_long', 'no_text'])
const MAYBE = new Set(['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'])
const KNOWN = new Set([...REVOKED, ...CANNOT_POST, ...BAD_TEXT, ...MAYBE, 'ratelimited', 'thread_not_found'])

type Deps = { fetch: FetchFn; clock: Clock; log: Pick<Logger, 'warn' | 'info'> }
type Step = PostOutcome | { kind: 'limited'; waitS: number | undefined }

async function once(d: Deps, token: string, conn: string, post: Post): Promise<Step> {
  const body = JSON.stringify({
    channel: post.channel,
    text: post.text,
    // Slack's own default, said out loud: plain "@channel" and "@here" words are never turned into mentions (no link_names either).
    // Only the markup forms <!here> and <!subteam^...> notify, and those are handled by neutraliseMentions before the post.
    parse: 'none',
    ...(post.thread_ts ? { thread_ts: post.thread_ts } : {}),
  })
  let res: Response
  try {
    res = await d.fetch(SLACK_POST_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    })
  } catch (e) {
    d.log.warn('slack reply: fetch failed', {
      conn,
      class: (e as Error)?.name === 'TimeoutError' ? 'timeout' : 'network',
    })
    return { kind: 'maybe', say: REPLY_SENTENCES.maybe }
  }
  const header = res.headers.get('retry-after')
  const waitS = header !== null && /^\d{1,6}$/.test(header) ? Number(header) : undefined
  if (res.status === 429) return { kind: 'limited', waitS }
  if (res.status >= 500) {
    d.log.warn('slack reply: server error', { conn, http: res.status })
    return { kind: 'maybe', say: REPLY_SENTENCES.maybe }
  }
  let j: Record<string, unknown>
  try {
    j = (await res.json()) as Record<string, unknown>
  } catch {
    d.log.warn('slack reply: answer not read', { conn, http: res.status })
    return { kind: 'maybe', say: REPLY_SENTENCES.maybe }
  }
  if (j.ok === true) return { kind: 'sent' }
  const code = typeof j.error === 'string' ? j.error : ''
  // the code is logged only when it is one of Slack's own known words
  d.log.warn('slack reply: said no', { conn, code: KNOWN.has(code) ? code : 'other', http: res.status })
  if (code === 'ratelimited') return { kind: 'limited', waitS }
  if (REVOKED.has(code)) return { kind: 'not_sent', say: REPLY_SENTENCES.invalid, revoked: true }
  if (MAYBE.has(code)) return { kind: 'maybe', say: REPLY_SENTENCES.maybe }
  if (CANNOT_POST.has(code)) return { kind: 'not_sent', say: REPLY_SENTENCES.cannotPost }
  if (BAD_TEXT.has(code)) return { kind: 'not_sent', say: REPLY_SENTENCES.badText }
  if (code === 'thread_not_found') return { kind: 'not_sent', say: REPLY_SENTENCES.threadGone }
  return { kind: 'not_sent', say: REPLY_SENTENCES.refused }
}

export async function postMessage(d: Deps, token: string, conn: string, post: Post): Promise<PostOutcome> {
  const first = await once(d, token, conn, post)
  if (first.kind !== 'limited') return first
  const waitS = first.waitS
  if (waitS === undefined || waitS > RETRY_AFTER_MAX_S) return { kind: 'not_sent', say: REPLY_SENTENCES.busy }
  await new Promise<void>((resolve) => d.clock.setTimeout(resolve, waitS * 1000))
  const second = await once(d, token, conn, post)
  return second.kind === 'limited' ? { kind: 'not_sent', say: REPLY_SENTENCES.busy } : second
}

// ---- broadcast and user-group mentions ------------------------------------------------------------------------------------

/** What the card says when the text it asks the owner to send holds a broadcast or a user-group mention. */
export const NOTIFY_WARNING = 'This will notify everyone in the channel.'

// `group` is Slack's older private-channel form of @channel
const BROADCAST = /<!(channel|here|everyone|group)(?:\|[^>]*)?>/gi
const GROUP = /<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/gi

/** True when the text holds <!channel>, <!here>, <!everyone> (with or without a label) or a <!subteam^...> user-group mention. */
export function hasBroadcast(text: string): boolean {
  return new RegExp(BROADCAST.source, 'i').test(text) || new RegExp(GROUP.source, 'i').test(text)
}

/**
 * Turns the mentions that notify many people into plain words Slack shows as text: `<!here>` and `<!here|here>` become `@here`
 * (likewise `@channel`, `@everyone`); a user group becomes its label (`<!subteam^S1|@oncall>` is `@oncall`) or `@usergroup` (also when the label holds an HTML entity such as `&amp;`).
 * The post is sent with parse=none, so those words are not turned back into mentions. A single user, `<@U...>`, a channel link and
 * any other text are left exactly as they are.
 */
export function neutraliseMentions(text: string): { text: string; broadcast: boolean; group: boolean } {
  let broadcast = false
  let group = false
  const out = text
    .replace(BROADCAST, (_m, word: string) => {
      broadcast = true
      return `@${word.toLowerCase()}`
    })
    .replace(GROUP, (_m, label: string | undefined) => {
      group = true
      // a label Slack escaped (`R&amp;D`) is not shown as text: an unescaped "&" is not safe in a post, so any entity means `@usergroup`
      if (/&[#\w]+;/.test(label ?? '')) return '@usergroup'
      const name = (label ?? '').replace(/[^\p{L}\p{N}_ .-]/gu, '').trim()
      return name ? `@${name}` : '@usergroup'
    })
  return { text: out, broadcast, group }
}

/** The sentence added to the tool's answer when a mention was turned into plain text. */
export function neutralisedSentence(n: { broadcast: boolean; group: boolean }): string {
  const what = n.broadcast && n.group ? 'A channel-wide or user-group' : n.broadcast ? 'A channel-wide' : 'A user-group'
  return `${what} mention was sent as plain text, so it notified nobody.`
}
