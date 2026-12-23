// #2150: a Slack reply card approved while the bridge was off. The relay replays the tap at connect and the bridge posts to Slack; the
// schedule service's start-up sweep (failStuckCards) must not fail that card meanwhile: the reply is sent, and its card says so.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import {
  type CardT,
  CONFIG_PROPOSE_FEATURE,
  newUlid,
  type SecretStore,
  SLACK_BOT_READ_FEATURE,
} from '@talos-app/protocol'
import { mkFrame, t, waitFor } from '@talos-app/testkit'
import { type Harness, startHarness, systemNotices } from './helpers.ts'

setDefaultTimeout(t(400_000))
const CONN = 'cn_0123456789abcdefghijAB'
const TEAM = 'T0TEAM001'
const BOT = 'U0BOT0001'
let h: Harness | undefined
let answer = () => {}
afterEach(async () => {
  answer()
  await h?.stop()
  h = undefined
})

test('a Slack reply approved while the bridge was off is sent, and its card does not say it failed', async () => {
  const posts: string[] = []
  const slackAnswers = new Promise<void>((r) => {
    answer = r
  })
  const start = async (home?: string) => {
    const store = {
      backend: 'file_0600',
      strength: 'file',
      get: async () => JSON.stringify({ token: 'made-up-token', user_id: BOT, team_id: TEAM }),
      set: async () => {},
      delete: async () => {},
      has: async () => true,
    } as unknown as SecretStore
    const x = await startHarness({
      ...(home ? { home, startBridge: false } : {}),
      relay: { relayFeatures: ['schedules/1', SLACK_BOT_READ_FEATURE, CONFIG_PROPOSE_FEATURE] },
      bridge: {
        slack: {
          store: async () => store,
          fetch: (async (url: string, init: RequestInit) => {
            if (url.endsWith('/auth.test'))
              return Response.json({ ok: true, user_id: BOT, team_id: TEAM, user: 'bot', team: 'Acme' })
            posts.push((JSON.parse(String(init.body)) as { text: string }).text)
            await slackAnswers // the post is out and Slack has not answered yet, for as long as the test wants
            return Response.json({ ok: true })
          }) as never,
        },
      },
    } as never)
    h = x
    const http = x.bridge.ctx.http as unknown as Record<string, unknown>
    http.getSlackBot = async () => ({
      kind: 'found',
      bot: {
        name: 'Support bot',
        thread: 'general',
        status: 'active',
        bot_user_id: BOT,
        bot_app_id: 'A0APP0001',
        team_id: TEAM,
      },
    })
    http.listSlackBots = async () => []
    return x
  }

  const before = await start()
  await before.bridge.ctx.slackBots?.idle()
  const event = `e_${newUlid()}`
  before.relay.sendToBridge({
    type: 'hook.event',
    id: newUlid(),
    delivery: 'live',
    event: {
      id: event,
      source: 'slack',
      connection: CONN,
      kind: 'slack.bot_dm',
      title: 'Direct message to the bot',
      summary: 'Is the build green?',
      actor: { name: 'Sam' },
      ts: new Date().toISOString(),
      thread: 'general',
      work: false,
      priority: 'normal',
      dedup_key: `slack:${event}`,
      reply_to: { channel: 'D0123ABCD', ts: '1700000000.000100', team_id: TEAM, bot_user_id: BOT },
    },
  } as never)
  await waitFor(() => before.notes.length > 0, t(8000), 'the event note')
  const r = await before.bridge.callTool('slack_reply', { thread_id: 'general', event_id: event, text: 'Yes, green.' })
  expect(r.isError, JSON.stringify(r.content)).toBeFalsy()
  const card = before.relay.frames.find((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')?.raw
    .card as CardT
  const home = before.home
  await before.stop()
  h = undefined

  // the bridge is off (an update, a reboot); the owner taps Send, and the relay keeps the tap
  const x = await start(home)
  const signed = await x.app.sign({
    ...mkFrame('card.resolve'),
    card_id: card.id,
    action: 'primary',
    payload_hash: card.payload_hash,
  } as never)
  x.relay.sendToBridge(signed as never, { durable: true })
  x.bridge.start()
  const updates = () =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.update' && f.raw.card_id === card.id)
      .map((f) => f.raw.state)
  await waitFor(() => posts.length === 1, t(30_000), 'the post to Slack')
  await waitFor(() => x.bridge.ctx.schedules?.armed === true, t(30_000), 'schedules armed')
  // the start-up sweep runs once the scheduler has answered: on a cold start, while Slack is still being asked. Run by hand here, then.
  await x.bridge.ctx.schedules?.failStuckCards()
  expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('resolved')
  answer()
  await waitFor(() => systemNotices(x).some((l) => l.startsWith('Replied in Slack')), t(30_000), 'the reply line')
  await waitFor(() => updates().includes('done'), t(30_000), 'the card ends')
  expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('done')
  expect(updates()).toEqual(['resolved', 'done'])
  expect(posts).toEqual(['Yes, green.'])
})
