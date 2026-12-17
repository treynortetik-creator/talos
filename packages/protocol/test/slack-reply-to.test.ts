// The reply target a Slack bot event carries (#1812) and the two bridge-signed Slack bot reads. The field is optional, so
// an old bridge (which has no such field in its schema) must still take the frame, and drop what it does not know.
import { describe, expect, it } from 'vitest'
import {
  HookDigestFrame,
  HookEventFrame,
  InboxItem,
  NormalizedEvent,
  ReplyTo,
  routes,
  SLACK_BOT_READ_FEATURE,
  SlackBotConnection,
  SlackBotListItem,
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

describe('ReplyTo', () => {
  it('takes the five fields, with thread_ts optional', () => {
    expect(ReplyTo.safeParse(REPLY).success).toBe(true)
    expect(ReplyTo.safeParse({ ...REPLY, thread_ts: '1900000000.000050' }).success).toBe(true)
  })
  it('refuses a malformed id or timestamp, and a missing field', () => {
    for (const bad of [
      { channel: 'X0EXAMPLE01' },
      { channel: 'd0example01' },
      { channel: 'D0' },
      { ts: '1900000000.1' },
      { ts: '1900000000' },
      { thread_ts: '19000000.000050' },
      { team_id: 'U0EXAMPLE01' },
      { team_id: 'T0' },
      { bot_user_id: 'B0BOT00001' },
    ])
      expect(ReplyTo.safeParse({ ...REPLY, ...bad }).success, JSON.stringify(bad)).toBe(false)
    for (const k of ['channel', 'ts', 'team_id', 'bot_user_id'])
      expect(ReplyTo.safeParse({ ...REPLY, [k]: undefined }).success, k).toBe(false)
  })
})

describe('reply_to on a hook.event', () => {
  it('is optional, and kept when present and valid', () => {
    expect(NormalizedEvent.safeParse(EVENT).success).toBe(true)
    const withIt = HookEventFrame.parse(hookEvent({ ...EVENT, reply_to: REPLY }))
    expect(withIt.event.reply_to).toEqual(REPLY)
    expect(HookEventFrame.safeParse(hookEvent({ ...EVENT, reply_to: { ...REPLY, channel: 'nope' } })).success).toBe(
      false,
    )
  })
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
  it('is plain z.object all the way down, so an unknown key is stripped, never refused', () => {
    // the frame base and the event: a strict object here would make an old bridge refuse the frame
    const parsed = HookEventFrame.parse(hookEvent({ ...EVENT, future_field: 1 }))
    expect(parsed.event).not.toHaveProperty('future_field')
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
  it('GET /bridge/slack-bots is a bridge-sig route returning ids-free list items', () => {
    expect(routes.bridgeSlackBots).toMatchObject({ method: 'GET', path: '/bridge/slack-bots', auth: 'bridge-sig' })
    const item = { conn_id: 'cn_0123456789abcdefghijkl', name: 'Build bot', thread: 'work', status: 'paused' }
    expect(routes.bridgeSlackBots.res.safeParse([item]).success).toBe(true)
    expect(SlackBotListItem.parse({ ...item, bot_user_id: 'U0BOT00001' })).toEqual(item) // learned ids are stripped
  })
})

describe('the relay feature for the Slack bot reads', () => {
  it('is named slack-bot-read/1', () => {
    expect(SLACK_BOT_READ_FEATURE).toBe('slack-bot-read/1')
  })
  it('the real 404 of both reads is documented with its own body', () => {
    expect(routes.bridgeSlackBot.note).toContain('not_a_bot_connection')
    expect(routes.bridgeSlackBots.note).not.toContain('Not Found')
  })
})
