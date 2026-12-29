import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getIntegration, moduleExtras } from '../../src/index.ts'
import { conn, fixture, NOW, raw } from '../wp3/helpers.ts'

const slack = getIntegration('slack')
const enc = (s: string) => new TextEncoder().encode(s)
const SECRET = '8f742231b10e8888abcd99yyyzzz85a5'
const sig = (secret: string, ts: number, body: string) =>
  `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`
const nowS = Math.floor(NOW / 1000)
const req = (body: string, over: { secret?: string; ts?: number; headers?: Record<string, string> } = {}) => {
  const ts = over.ts ?? nowS
  return {
    headers: {
      'x-slack-signature': sig(over.secret ?? SECRET, ts, body),
      'x-slack-request-timestamp': String(ts),
      ...over.headers,
    },
    rawBody: enc(body),
    url: 'https://relay.example.com/hook/slack/cn_x',
    now: NOW,
  }
}
const c = { secrets: [SECRET], extra: {} }

describe('slack verifier', () => {
  it("matches Slack's published example (signing secret 8f74…85a5, timestamp 1531420618)", () => {
    const body =
      'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c'
    const r = slack.verify(
      {
        headers: {
          'x-slack-signature': 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503',
          'x-slack-request-timestamp': '1531420618',
        },
        rawBody: enc(body),
        url: 'u',
        now: 1531420618_000,
      },
      c,
    )
    expect(r).toMatchObject({ ok: true })
  })
  it('rejects a bad signature, tampered body, wrong secret, missing headers and a stale timestamp', async () => {
    const body = fixture('slack/fixtures/dm.json')
    expect(await slack.verify(req(body), c)).toEqual({ ok: true, deliveryKey: 'slack:Ev0EXAMPLE01' })
    expect((await slack.verify({ ...req(body), rawBody: enc(`${body} `) }, c)).ok).toBe(false)
    expect((await slack.verify(req(body, { secret: 'nope' }), c)).ok).toBe(false)
    expect(await slack.verify(req(body, { headers: { 'x-slack-signature': 'v0=00' } }), c)).toMatchObject({ ok: false })
    const { 'x-slack-signature': _x, ...rest } = req(body).headers
    expect(await slack.verify({ ...req(body), headers: rest }, c)).toEqual({ ok: false, reason: 'missing_header' })
    expect(await slack.verify(req(body, { ts: nowS - 301 }), c)).toEqual({ ok: false, reason: 'stale_timestamp' })
    expect(await slack.verify(req(body, { ts: nowS + 301 }), c)).toEqual({ ok: false, reason: 'stale_timestamp' })
    expect((await slack.verify(req(body, { ts: nowS - 299 }), c)).ok).toBe(true)
  })
})

// An agent's bot: a connection made with identity 'bot' listens to the bot user's events, not the owner's.
describe('slack bot connection', () => {
  const BOT = 'U0BOT00001'
  const OTHER_BOT = 'U0BOT00002'
  const APP = 'A0EXAMPLE1' // the fixture's api_app_id
  const base = JSON.parse(fixture('slack/fixtures/dm.json'))
  /** A delivery to the bot: its authorization is the bot user's. */
  const toBot = (ev: object = {}, top: object = {}, auth = BOT) =>
    raw(
      JSON.stringify({
        ...base,
        authorizations: [{ enterprise_id: null, team_id: 'T0EXAMPLE1', user_id: auth, is_bot: true }],
        ...top,
        event: { ...base.event, text: 'can you check the build?', ...ev },
      }),
    )
  let n = 0
  const TEAM = 'T0EXAMPLE1' // the fixture's team_id
  const bc = (extra: Record<string, string> = { identity: 'bot', bot_user_id: BOT, bot_app_id: APP, team_id: TEAM }) =>
    conn({ id: `cn_bot${String(++n).padStart(19, '0')}`, integration: 'slack', thread: 'work', work: true, extra })
  const ex = moduleExtras(slack)
  /** `siblingExtra` as the relay calls it: the siblings with when they were made, and now. */
  const sibs = (c: ReturnType<typeof bc>, list: Array<ReturnType<typeof bc>>, madeAt = NOW, now = NOW) =>
    ex.siblingExtra?.(
      c,
      list.map((x) => ({ ...x, createdAt: madeAt })),
      now,
    )

  it('loop guard: the bot connection drops its own bot (by user id, bot_id or the bot_message subtype) and other bots', () => {
    const pf = (r: ReturnType<typeof raw>, c = bc()) => slack.prefilter?.(r, c)
    expect(pf(toBot({ user: BOT }))).toBe(false) // the agent's own reply comes back as an event
    expect(pf(toBot({ user: BOT, bot_id: 'B0BOT00001' }))).toBe(false)
    expect(pf(toBot({ subtype: 'bot_message', bot_id: 'B0BOT00001', user: undefined }))).toBe(false)
    expect(pf(toBot({ user: OTHER_BOT, bot_id: 'B0BOT00002' }))).toBe(false) // another app's bot: no bot-to-bot loops
    // before the id is known (first event): its own messages still go, by bot_id / subtype alone
    const fresh = bc({ identity: 'bot' })
    expect(pf(toBot({ user: BOT, bot_id: 'B0BOT00001' }), fresh)).toBe(false)
    expect(pf(toBot({ subtype: 'bot_message', bot_id: 'B0BOT00001' }), fresh)).toBe(false)
    expect(pf(toBot(), fresh)).toBe(true) // a person's DM is kept
    // a mention cannot be recognised without the id, so it is dropped rather than guessed
    expect(pf(toBot({ channel: 'C0EXAMPLE01', channel_type: 'channel', text: `<@${BOT}> hi` }), fresh)).toBe(false)
  })

  it("loop guard the other way: the owner's connection drops what its bot connections' bots say", () => {
    const owner = conn({ integration: 'slack', thread: 'work', work: true, extra: { owner_slack_id: 'U0OWNER001' } })
    const other = bc({ identity: 'bot', bot_user_id: OTHER_BOT, bot_app_id: 'A0EXAMPLE2' })
    const extra = sibs(owner, [bc(), other, owner]) ?? {}
    expect(extra).toEqual({ sibling_bot_ids: `${BOT},${OTHER_BOT}`, sibling_bot_apps: `${APP},A0EXAMPLE2` })
    const withSibs = { ...owner, extra: { ...owner.extra, ...extra } }
    const fromBot = (ev: object) =>
      raw(JSON.stringify({ ...base, event: { ...base.event, bot_id: 'B0BOT00001', text: 'done', ...ev } }))
    expect(slack.prefilter?.(fromBot({ user: BOT }), withSibs)).toBe(false)
    expect(slack.prefilter?.(fromBot({ user: OTHER_BOT }), withSibs)).toBe(false)
    // a bot posting under a custom name: no user id, only its bot_id and app id
    const custom = { user: undefined, subtype: 'bot_message', app_id: APP, username: 'Deploys' }
    expect(slack.prefilter?.(fromBot(custom), withSibs)).toBe(false)
    // other apps' bots and people still reach the owner
    expect(slack.prefilter?.(fromBot({ user: 'U0ELSEBOT1', app_id: 'A0ELSEAPP1' }), withSibs)).toBe(true)
    expect(slack.prefilter?.(raw(fixture('slack/fixtures/dm.json')), withSibs)).toBe(true)
  })

  it('an event Slack delivered for a person, or for another bot, is never taken by a bot connection', async () => {
    // one app with user scopes too: the owner's own DM arrives with the owner's (non-bot) authorization
    const forPerson = raw(fixture('slack/fixtures/dm.json'))
    expect(slack.prefilter?.(forPerson, bc())).toBe(false)
    expect(slack.prefilter?.(forPerson, bc({ identity: 'bot' }))).toBe(false)
    expect(await slack.normalize(forPerson, bc())).toEqual([])
    expect(ex.learn?.(forPerson, bc({ identity: 'bot' }))).toEqual({ refuse: 'not_bot' })
    const noAuth = raw(JSON.stringify({ ...base, authorizations: undefined }))
    expect(slack.prefilter?.(noAuth, bc())).toBe(false)
    expect(ex.learn?.(noAuth, bc())).toEqual({ refuse: 'not_bot' })
    expect(ex.learn?.(toBot(), bc({ identity: 'bot' }))).toMatchObject({ extra: { bot_user_id: BOT, team_id: TEAM } })
    expect(ex.learn?.(toBot({}, {}, OTHER_BOT), bc())).toEqual({ refuse: 'other_bot' })
    expect(slack.prefilter?.(toBot({}, {}, OTHER_BOT), bc())).toBe(false)
  })

  describe('reply_to', () => {
    const replyOf = async (r: ReturnType<typeof raw>) => (await slack.normalize(r, bc()))[0]?.reply_to
    it("takes the team from the bot's own authorization, not the envelope (Slack Connect)", async () => {
      const shared = (auth: object) =>
        toBot({}, { team_id: 'T0OTHERORG', authorizations: [{ user_id: BOT, is_bot: true, ...auth }] })
      expect((await replyOf(shared({ team_id: TEAM })))?.team_id).toBe(TEAM)
      expect(ex.learn?.(shared({ team_id: TEAM }), bc({ identity: 'bot' }))).toEqual({
        extra: { bot_user_id: BOT, bot_app_id: APP, team_id: TEAM },
      })
      // no team on the authorization: the envelope's is the fallback
      expect((await replyOf(shared({})))?.team_id).toBe('T0OTHERORG')
      expect(ex.learn?.(shared({}), bc({ identity: 'bot', bot_user_id: BOT, bot_app_id: APP }))).toEqual({
        extra: { team_id: 'T0OTHERORG' },
      })
    })
  })
})
