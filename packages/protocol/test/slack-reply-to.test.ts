// The reply target a Slack bot event carries (#1812) and the two bridge-signed Slack bot reads. The field is optional, so
// an old bridge (which has no such field in its schema) must still take the frame, and drop what it does not know.
import { describe, expect, it } from 'vitest'
import {
  HookDigestFrame,
  HookEventFrame,
  InboxItem,
  NormalizedEvent,
  routes,
  SlackBotConnection,
} from '../src/index.ts'

const REPLY = {
  channel: 'D0EXAMPLE01',
  ts: '1900000000.000100',
  team_id: 'T0EXAMPLE01',
  bot_user_id: 'U0BOT00001',
}
const EVENT = {
  id: 'e_01JBF3WA0H1J2K3M4N5P6Q7R8S',
  source: 'slack',
  connection: 'cn_0123456789abcdefghijkl',
  kind: 'slack.bot_dm',
  title: 'Direct message to the bot from @U0SENDER01',
  summary: '@U0SENDER01: hi',
  actor: { id: 'U0SENDER01' },
  ts: '2030-01-01T00:00:00.000Z',
  thread: 'inbox',
  work: false,
  priority: 'high',
  dedup_key: 'slack:Ev0A',
}
const hookEvent = (event: object) => ({
  v: 1,
  id: '01JBF3WA0H1J2K3M4N5P6Q7R8S',
  ts: '2030-01-01T00:00:00.000Z',
  type: 'hook.event',
  event,
  delivery: 'live',
})

describe('reply_to on a hook.event', () => {
  it('an old bridge parse (a schema without the field) takes the frame and strips it', () => {
    const OldEvent = NormalizedEvent.omit({ reply_to: true })
    const OldHookEvent = HookEventFrame.extend({ event: OldEvent })
    const OldDigest = HookDigestFrame.extend({
      events: HookDigestFrame.shape.events.element.omit({ reply_to: true }).array(),
    })
    const old = OldHookEvent.parse(hookEvent({ ...EVENT, reply_to: REPLY }))
    expect(old.event).not.toHaveProperty('reply_to')
    expect(old.event.id).toBe(EVENT.id)
    const digest = OldDigest.parse({
      v: 1,
      id: '01JBF3WA0H1J2K3M4N5P6Q7R8S',
      ts: '2030-01-01T00:00:00.000Z',
      type: 'hook.digest',
      window: { start: '2030-01-01T00:00:00.000Z', end: '2030-01-01T07:00:00.000Z' },
      threads: [],
      events: [{ ...EVENT, reply_to: REPLY }],
    })
    expect(digest.events[0]).not.toHaveProperty('reply_to')
  })
  it('never reaches the browser: an inbox item has no reply_to', () => {
    const item = InboxItem.parse({ ...EVENT, reply_to: REPLY, state: 'new' })
    expect(item).not.toHaveProperty('reply_to')
  })
})

describe('bridge-signed Slack bot reads', () => {
  it('GET /bridge/slack-bot/:conn_id is a bridge-sig route returning the connection and its learned ids', () => {
    expect(routes.bridgeSlackBot).toMatchObject({
      method: 'GET',
      path: '/bridge/slack-bot/:conn_id',
      auth: 'bridge-sig',
    })
    const ok = {
      name: 'Build bot',
      thread: 'work',
      status: 'active',
      bot_user_id: 'U0BOT00001',
      bot_app_id: 'A0EXAMPLE01',
      team_id: 'T0EXAMPLE01',
    }
    expect(routes.bridgeSlackBot.res.safeParse(ok).success).toBe(true)
    expect(SlackBotConnection.safeParse({ ...ok, bot_user_id: null, bot_app_id: null, team_id: null }).success).toBe(
      true,
    )
    expect(SlackBotConnection.safeParse({ ...ok, status: 'gone' }).success).toBe(false)
  })
})
