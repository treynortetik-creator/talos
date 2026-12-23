// Slack bot connections through the real relay pipeline: a connection made for an agent's bot learns the bot's user id
// from its first event and refuses another bot's events after that; the owner's connection drops what that bot says.
import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { framesOf, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

const WORK_THREAD = {
  id: 'work',
  name: 'Work',
  icon: 'briefcase',
  kind: 'fixed' as const,
  order: 5,
  notify: 'all' as const,
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
}
const SIGNING = '0123456789abcdef0123456789abcdef'
const BOT = 'U0BOT00001'
const OTHER_BOT = 'U0BOT00002'

function slackRelay(more?: (c: Parameters<NonNullable<Parameters<typeof setup>[0]>['config'] & {}>[0]) => void) {
  const s = setup({
    random: () => 0,
    config: (c) => {
      c.threads.push(WORK_THREAD)
      c.work.thread = 'work'
      c.work.enabled = ['slack']
      more?.(c)
    },
  })
  let n = 0
  const deliver = (
    connId: string,
    auth: { user_id: string; is_bot: boolean },
    ev: object,
    eventId = `Ev0B${++n}`,
    app = 'A0EXAMPLE',
  ) => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T0EXAMPLE',
      api_app_id: app,
      event_id: eventId,
      authorizations: [auth],
      event: {
        type: 'message',
        channel: 'D0EXAMPLE',
        channel_type: 'im',
        text: 'hi',
        ts: `1761660000.00000${n}`,
        ...ev,
      },
    })
    const ts = String(Math.floor(s.f.clock.now() / 1000))
    return s.post('slack', connId, body, {
      'content-type': 'application/json',
      'x-slack-signature': `v0=${createHmac('sha256', SIGNING).update(`v0:${ts}:${body}`).digest('hex')}`,
      'x-slack-request-timestamp': ts,
    })
  }
  const extra = (id: string) =>
    JSON.parse((s.f.db.prepare('select extra from hooks_connections where id = ?').get(id) as { extra: string }).extra)
  const reasons = (id: string) =>
    (
      s.f.db.prepare('select reason from hooks_deliveries where conn_id = ? order by at, id').all(id) as Array<{
        reason: string
      }>
    ).map((r) => r.reason)
  const kinds = async () => {
    await s.drain()
    return s.eventBodies().map((e) => (e as { kind: string }).kind)
  }
  return { s, deliver, extra, reasons, kinds }
}

describe('Slack bot connection (relay)', () => {
  it("learns the bot's id from its first event, keeps it, and refuses another bot's events", async () => {
    const { s, deliver, extra, reasons, kinds } = slackRelay()
    const bot = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
    expect(extra(bot.id)).toEqual({ identity: 'bot' })
    expect((await deliver(bot.id, { user_id: BOT, is_bot: true }, { user: 'U0PERSON1' })).status).toBe(200)
    expect(extra(bot.id)).toEqual({ identity: 'bot', bot_user_id: BOT, bot_app_id: 'A0EXAMPLE', team_id: 'T0EXAMPLE' })
    expect(await kinds()).toEqual(['slack.bot_dm'])
    // its own reply comes back as an event: dropped before storage
    await deliver(bot.id, { user_id: BOT, is_bot: true }, { user: BOT, bot_id: 'B0BOT00001' })
    // a different bot's event (a secret pasted into the wrong connection): refused, recorded, nothing learned
    expect((await deliver(bot.id, { user_id: OTHER_BOT, is_bot: true }, { user: 'U0PERSON1' })).status).toBe(200)
    expect(extra(bot.id)).toEqual({ identity: 'bot', bot_user_id: BOT, bot_app_id: 'A0EXAMPLE', team_id: 'T0EXAMPLE' })
    expect(reasons(bot.id).slice(-2)).toEqual(['prefiltered', 'other_bot'])
    expect(await kinds()).toEqual(['slack.bot_dm'])
  })

  it("the owner's connection holds back bot messages until the bot is known, then drops only its bot's", async () => {
    const { s, deliver, kinds, reasons } = slackRelay()
    const owner = await s.create('slack', { fields: { signing_secret: SIGNING } })
    const bot = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
    const asOwner = { user_id: 'U0OWNER', is_bot: false }
    // first event case: the bot connection has not heard from Slack yet, so every bot message to the owner is held back
    await deliver(owner.id, asOwner, { user: BOT, bot_id: 'B0BOT00001', text: 'first' })
    await deliver(owner.id, asOwner, { user: 'U0PERSON1', text: 'a person' })
    expect(await kinds()).toEqual(['slack.dm'])
    await deliver(bot.id, { user_id: BOT, is_bot: true }, { user: 'U0PERSON1' }) // the bot learns its ids
    await deliver(owner.id, asOwner, { user: BOT, bot_id: 'B0BOT00001', text: 'second' })
    await deliver(owner.id, asOwner, {
      subtype: 'bot_message',
      bot_id: 'B0BOT00001',
      app_id: 'A0EXAMPLE',
      text: 'named',
    })
    await deliver(owner.id, asOwner, { user: 'U0ELSEBOT1', bot_id: 'B0ELSE0001', app_id: 'A0ELSEAPP1', text: 'ci' })
    expect(await kinds()).toEqual(['slack.dm', 'slack.bot_dm', 'slack.dm'])
    expect(reasons(owner.id)[0]).toBe('held_bot_unknown') // shown in Recent deliveries
  })

  it('a new bot id or signing secret saved later is learned again, not refused forever', async () => {
    const { s, deliver, extra, kinds } = slackRelay()
    const bot = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
    await deliver(bot.id, { user_id: BOT, is_bot: true }, { user: 'U0PERSON1' })
    expect(extra(bot.id)).toMatchObject({ bot_user_id: BOT, bot_app_id: 'A0EXAMPLE' })
    const creds = (fields: Record<string, string>) =>
      s.api('POST', `/api/connections/${bot.id}/credentials`, { fields })
    expect(await (await creds({ bot_user_id: OTHER_BOT })).json()).toMatchObject({ ok: true })
    const at = String(s.f.clock.now())
    expect(extra(bot.id)).toEqual({ identity: 'bot', bot_user_id: OTHER_BOT, bot_relearn_at: at }) // app id: again
    await deliver(bot.id, { user_id: OTHER_BOT, is_bot: true }, { user: 'U0PERSON1' }, 'Ev0NEW', 'A0OTHERAPP')
    expect(extra(bot.id)).toMatchObject({ bot_user_id: OTHER_BOT, bot_app_id: 'A0OTHERAPP' })
    expect(await kinds()).toEqual(['slack.bot_dm', 'slack.bot_dm'])
  })

  it('refuses events Slack delivered for a person on a bot connection, and a retry of a refused event', async () => {
    const { s, deliver, extra, reasons, kinds } = slackRelay()
    const bot = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
    await deliver(bot.id, { user_id: 'U0OWNER', is_bot: false }, { user: 'U0PERSON1', text: 'private' })
    expect(extra(bot.id)).toEqual({ identity: 'bot' }) // nothing learned from a person's event
    await deliver(bot.id, { user_id: BOT, is_bot: true }, { user: 'U0PERSON1' }, 'Ev0FIRST')
    await deliver(bot.id, { user_id: OTHER_BOT, is_bot: true }, { user: 'U0PERSON1' }, 'Ev0WRONG')
    await deliver(bot.id, { user_id: OTHER_BOT, is_bot: true }, { user: 'U0PERSON1' }, 'Ev0WRONG') // Slack's retry
    const r = reasons(bot.id)
    // The refused event and its retry share one other_bot row (counted, not one row each).
    expect([r[0], r.at(-1)]).toEqual(['not_bot', 'other_bot'])
    expect(r.filter((x) => x === 'other_bot' || x === 'not_bot')).toHaveLength(2)
    const counted = s.f.db
      .prepare("select received from hooks_deliveries where conn_id = ? and reason = 'other_bot'")
      .get(bot.id) as { received: number }
    expect(counted.received).toBe(2)
    expect(await kinds()).toEqual(['slack.bot_dm'])
  })

  // P5-B3: bots' messages to the owner used to be refused (lost) for up to a day while a bot connection had not learned its
  // bot. They are now held and replayed once the bot is known.
  describe('held bot messages', () => {
    const asOwner = { user_id: 'U0OWNER', is_bot: false }
    const ELSE = { user: 'U0ELSEBOT1', bot_id: 'B0ELSE0001', app_id: 'A0ELSEAPP1' }
    const own = { user: BOT, bot_id: 'B0BOT00001' }

    it("holds a bot message until the bot is known, then replays it (the bot's own is dropped, another bot's comes through)", async () => {
      const { s, deliver, kinds, reasons } = slackRelay()
      const owner = await s.create('slack', { fields: { signing_secret: SIGNING } })
      const bot = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
      await deliver(owner.id, asOwner, { ...ELSE, text: 'build passed' })
      await deliver(owner.id, asOwner, { ...own, text: 'agent echo' })
      await deliver(owner.id, asOwner, { user: 'U0PERSON1', text: 'a person' })
      expect(await kinds()).toEqual(['slack.dm']) // only the person's, so far
      expect(reasons(owner.id).slice(0, 2)).toEqual(['held_bot_unknown', 'held_bot_unknown'])
      await deliver(bot.id, { user_id: BOT, is_bot: true }, { user: 'U0PERSON1' }) // the bot learns its ids
      await s.tick()
      expect(await kinds()).toEqual(['slack.dm', 'slack.dm', 'slack.bot_dm']) // the person, the replayed CI message, the bot's DM
    })

    it('a learning window that closes with the bot still unknown wipes what was held; nothing replays', async () => {
      const { s, deliver, kinds, reasons } = slackRelay()
      const owner = await s.create('slack', { fields: { signing_secret: SIGNING } })
      await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } }) // never hears from Slack
      s.f.clock.jump(2 * 3_600_000)
      await deliver(owner.id, asOwner, { ...own, text: 'agent echo' })
      await deliver(owner.id, asOwner, { ...ELSE, text: 'build passed' })
      s.f.clock.jump(22 * 3_600_000) // the bot connection is now a day old: its window is over, held rows are 22 h old
      await s.tick()
      expect(await kinds()).toEqual([])
      const states = s.f.db.prepare('select state from hooks_inbound where conn_id = ?').all(owner.id) as Array<{
        state: string
      }>
      expect(states.map((r) => r.state)).toEqual(['wiped', 'wiped'])
      expect(reasons(owner.id).slice(0, 2)).toEqual(['held_bot_unknown', 'held_bot_unknown'])
      // the owner is told, once, in Recent deliveries, in plain words
      expect(reasons(owner.id).slice(2)).toEqual([
        expect.stringMatching(/^2 Slack messages from a bot were dropped: .*never connected/),
      ])
    })

    it('a bot added long ago and never installed does not stop the replay for a newer bot that learns', async () => {
      const { s, deliver, kinds } = slackRelay()
      const owner = await s.create('slack', { fields: { signing_secret: SIGNING } })
      await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } }) // A: never installed
      s.f.clock.jump(3 * 24 * 3_600_000)
      const b = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
      await deliver(owner.id, asOwner, { ...ELSE, text: 'build passed' })
      await deliver(owner.id, asOwner, { ...own, text: 'agent echo' })
      s.f.clock.jump(3_600_000)
      await deliver(b.id, { user_id: BOT, is_bot: true }, { user: 'U0PERSON1' })
      await s.tick()
      expect(await kinds()).toEqual(['slack.dm', 'slack.bot_dm']) // the CI message replays, the echo is dropped
    })
  })

  // #1812: the relay learns the team, tells the bridge who the bot is, and puts a reply target on bot events.
  describe('reply support (#1812)', () => {
    const TEAM = 'T0EXAMPLE'
    const BRIDGE = { 'x-test-bridge': 'k' }
    const bridgeGet = (s: ReturnType<typeof slackRelay>['s'], path: string, headers: Record<string, string> = BRIDGE) =>
      s.app.request(`${s.f.services.env.PUBLIC_ORIGIN}${path}`, { headers })
    const bot = { user_id: BOT, is_bot: true }

    it('GET /bridge/slack-bot/:id gives the name, thread, status and learned ids, signed by the bridge only', async () => {
      const { s, deliver } = slackRelay()
      const c = await s.create('slack', { name: 'Build bot', fields: { signing_secret: SIGNING, identity: 'bot' } })
      const path = `/bridge/slack-bot/${c.id}`
      await deliver(c.id, bot, { user: 'U0PERSON1' })
      expect((await bridgeGet(s, path, {})).status).toBe(401)
      expect((await bridgeGet(s, path, { 'x-test-session': 'none' })).status).toBe(401)
      const res = await bridgeGet(s, path)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        name: 'Build bot',
        thread: 'work',
        status: 'active',
        bot_user_id: BOT,
        bot_app_id: 'A0EXAMPLE',
        team_id: TEAM,
      })
    })

    it('the browser has no route to a bot connection by id with its learned ids', async () => {
      const { s, deliver } = slackRelay()
      const c = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
      await deliver(c.id, bot, { user: 'U0PERSON1' })
      const res = await s.api('GET', `/api/connections/${c.id}`)
      expect(JSON.stringify(await res.json())).not.toMatch(/bot_user_id|bot_app_id|team_id|T0EXAMPLE|U0BOT/)
      expect((await s.api('GET', `/api/slack-bot/${c.id}`)).status).toBe(404)
      expect((await s.api('GET', '/api/slack-bots')).status).toBe(404)
    })

    it('a bot event reaches the bridge with its reply_to; a threaded one keeps its thread_ts', async () => {
      const { s, deliver } = slackRelay()
      const c = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
      await deliver(c.id, bot, { user: 'U0PERSON1', channel: 'D0DM00001', ts: '1761660000.000100' })
      await deliver(c.id, bot, {
        user: 'U0PERSON1',
        channel: 'C0CHAN0001',
        channel_type: 'channel',
        text: `<@${BOT}> hi`,
        ts: '1761660001.000200',
      })
      await deliver(c.id, bot, {
        user: 'U0PERSON1',
        channel: 'D0DM00001',
        ts: '1761660002.000300',
        thread_ts: '1761660000.000100',
      })
      await s.drain()
      const events = framesOf(s.f.bus.toBridgeLog, 'hook.event').map((f) => f.event)
      const id = { team_id: TEAM, bot_user_id: BOT }
      expect(events.map((e) => e.reply_to)).toEqual([
        { channel: 'D0DM00001', ts: '1761660000.000100', ...id },
        { channel: 'C0CHAN0001', thread_ts: '1761660001.000200', ts: '1761660001.000200', ...id },
        { channel: 'D0DM00001', thread_ts: '1761660000.000100', ts: '1761660002.000300', ...id },
      ])
    })

    it('reply_to stays off the apps: the inbox list and the inbox.item frame carry none', async () => {
      const { s, deliver } = slackRelay()
      const c = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
      await deliver(c.id, bot, { user: 'U0PERSON1', channel: 'D0DM00001', ts: '1761660000.000100' })
      await s.drain()
      expect(framesOf(s.f.bus.toBridgeLog, 'hook.event')[0]?.event.reply_to).toBeDefined()
      const items = framesOf(s.f.bus.toAppsLog, 'inbox.item')
      expect(items.length).toBeGreaterThan(0)
      expect(JSON.stringify(items)).not.toMatch(/reply_to|bot_user_id|U0BOT00001/) // the url names the team; that is old
      const list = await (await s.api('GET', '/api/inbox?tab=priority')).text()
      expect(list).toContain('Direct message to the bot')
      expect(list).not.toMatch(/reply_to|bot_user_id|U0BOT00001/)
    })

    describe('quiet window', () => {
      const quiet = (c: { quiet_window: { start: string; end: string } | null; timezone: string }) => {
        c.quiet_window = { start: '22:00', end: '07:00' }
        c.timezone = 'UTC'
      }
      it('a bot DM inside the window reaches the bridge as a hook.event with its id, not in the digest', async () => {
        const { s, deliver } = slackRelay(quiet)
        const c = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
        s.f.clock.set(Date.parse('2030-03-05T23:30:00Z'))
        await deliver(c.id, bot, { user: 'U0PERSON1', channel: 'D0DM00001', ts: '1900000000.000100' }, 'Ev0QUIET1')
        await s.drain()
        const live = framesOf(s.f.bus.toBridgeLog, 'hook.event')
        expect(live).toHaveLength(1)
        expect(live[0]?.event).toMatchObject({ kind: 'slack.bot_dm', id: s.events()[0]?.event_id })
        expect(s.events()[0]?.collected).toBe(0)
        s.f.clock.set(Date.parse('2030-03-06T07:00:00Z'))
        await s.tick()
        expect(framesOf(s.f.bus.toBridgeLog, 'hook.digest')).toHaveLength(0) // nothing was collected for the digest
      })
    })

    describe('which team and which secret', () => {
      const deliverWith = (s: ReturnType<typeof slackRelay>['s'], connId: string, secret: string, body: object) => {
        const text = JSON.stringify(body)
        const ts = String(Math.floor(s.f.clock.now() / 1000))
        return s.post('slack', connId, text, {
          'content-type': 'application/json',
          'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${ts}:${text}`).digest('hex')}`,
          'x-slack-request-timestamp': ts,
        })
      }
      const payload = (over: object = {}, authTeam: string | undefined = TEAM, app = 'A0EXAMPLE') => ({
        type: 'event_callback',
        team_id: 'T0OTHERORG',
        api_app_id: app,
        event_id: `Ev0${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
        authorizations: [{ user_id: BOT, is_bot: true, ...(authTeam ? { team_id: authTeam } : {}) }],
        event: {
          type: 'message',
          channel: 'D0DM00001',
          channel_type: 'im',
          text: 'hi',
          user: 'U0P',
          ts: '1900000000.000100',
          ...over,
        },
      })

      it("takes the team from the bot's authorization, not the envelope (a Slack Connect channel can be another org's)", async () => {
        const { s, extra } = slackRelay()
        const c = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
        await deliverWith(s, c.id, SIGNING, payload())
        expect(extra(c.id).team_id).toBe(TEAM)
        await s.drain()
        expect(framesOf(s.f.bus.toBridgeLog, 'hook.event')[0]?.event.reply_to.team_id).toBe(TEAM)
      })

      it('after a secret change and the clear, an event signed with the old secret does not relearn', async () => {
        const { s, extra, kinds } = slackRelay()
        const c = await s.create('slack', { fields: { signing_secret: SIGNING, identity: 'bot' } })
        await deliverWith(s, c.id, SIGNING, payload())
        const NEW = 'fedcba9876543210fedcba9876543210'
        await s.api('POST', `/api/connections/${c.id}/credentials`, { fields: { signing_secret: NEW } })
        expect(extra(c.id)).not.toHaveProperty('team_id')
        // the old app's retry, still accepted for the grace day
        const res = await deliverWith(s, c.id, SIGNING, payload({}, 'T0OLDTEAM1', 'A0OLDAPP01'))
        expect(res.status).toBe(200)
        expect(extra(c.id)).not.toHaveProperty('team_id')
        expect(extra(c.id)).not.toHaveProperty('bot_app_id')
        // acknowledged, neither learned nor delivered: the old app's bot has nothing to say to this connection (#1916)
        expect(await kinds()).toEqual(['slack.bot_dm'])
        // the new secret learns normally
        await deliverWith(s, c.id, NEW, payload({}, 'T0NEWTEAM1', 'A0NEWAPP01'))
        expect(extra(c.id)).toMatchObject({ team_id: 'T0NEWTEAM1', bot_app_id: 'A0NEWAPP01' })
      })
    })
  })
})
