// Slack bot replies (#1812): the reply target a bot event carries, and the two bridge-signed reads the bridge uses to check
// who a bot connection is. Learned ids reach only the owner's own bridge, never a browser.
import { z } from 'zod'
import { ConnId, ThreadId } from './ids.ts'

/** In a relay's `ready.features` when it serves the two bridge-signed Slack bot reads. A relay without it answers Hono's own 404. */
export const SLACK_BOT_READ_FEATURE = 'slack-bot-read/1'

/**
 * The body of the real 404 of both reads: the connection is gone or is not a Slack bot connection. The bridge treats ONLY
 * this body as "gone"; any other 404 (an old or self-hosted relay with no such route) leaves a stored token alone.
 */
export const NOT_A_BOT_CONNECTION = { error: 'not_a_bot_connection' } as const

/** A Slack message timestamp: ten digits, a dot, six digits. */
export const SlackTs = z.string().regex(/^\d{10}\.\d{6}$/)

/**
 * Where a reply to a Slack bot event goes. `channel` is a C, D or G id (a bot DM must be a D id: the relay only sets it
 * that way); `thread_ts` is set when the reply belongs in a thread. Old bridges do not know the field and drop it.
 */
export const ReplyTo = z.object({
  channel: z.string().regex(/^[CDG][A-Z0-9]{2,20}$/),
  thread_ts: SlackTs.optional(),
  ts: SlackTs,
  team_id: z.string().regex(/^T[A-Z0-9]{2,20}$/),
  bot_user_id: z.string().regex(/^[UW][A-Z0-9]{2,20}$/),
})
export type ReplyToT = z.infer<typeof ReplyTo>

const ConnStatus = z.enum(['active', 'paused', 'error'])

/** `GET /bridge/slack-bot/:conn_id`. An id the relay has not learned yet is null (the bot has not had an event). */
export const SlackBotConnection = z.object({
  name: z.string(),
  thread: ThreadId,
  status: ConnStatus,
  bot_user_id: z
    .string()
    .regex(/^[UW][A-Z0-9]{2,20}$/)
    .nullable(),
  bot_app_id: z
    .string()
    .regex(/^A[A-Z0-9]{2,20}$/)
    .nullable(),
  team_id: z
    .string()
    .regex(/^T[A-Z0-9]{2,20}$/)
    .nullable(),
})
export type SlackBotConnectionT = z.infer<typeof SlackBotConnection>

/** One item of `GET /bridge/slack-bots`: no learned ids. */
export const SlackBotListItem = z.object({
  conn_id: ConnId,
  name: z.string(),
  thread: ThreadId,
  status: ConnStatus,
})
export type SlackBotListItemT = z.infer<typeof SlackBotListItem>
