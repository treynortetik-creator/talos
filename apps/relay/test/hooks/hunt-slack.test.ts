import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import type { RateLimiter } from '../../src/auth/limits.ts'
import { type HookRequest, handleHookRequest } from '../../src/hooks/ingest.ts'
import { setup } from './harness.ts'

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
const OLD = '0123456789abcdef0123456789abcdef'
const NEW = 'fedcba9876543210fedcba9876543210'

function slackRelay() {
  const s = setup({
    random: () => 0,
    config: (c) => {
      c.threads.push(WORK_THREAD)
      c.work.thread = 'work'
      c.work.enabled = ['slack']
    },
  })
  let n = 0
  const signed = (
    secret: string,
    auth: { user_id: string; is_bot: boolean },
    ev: object,
    app: string,
  ): { body: string; headers: Record<string, string> } => {
    n++
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: 'T0EXAMPLE',
      api_app_id: app,
      event_id: `Ev0H${n}`,
      authorizations: [auth],
      event: { type: 'message', channel: 'D0EXAMPLE', channel_type: 'im', text: 'hi', ts: `1761660000.000${n}`, ...ev },
    })
    const ts = String(Math.floor(s.f.clock.now() / 1000))
    return {
      body,
      headers: {
        'content-type': 'application/json',
        'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`,
        'x-slack-request-timestamp': ts,
      },
    }
  }
  const deliver = (
    connId: string,
    secret: string,
    auth: { user_id: string; is_bot: boolean },
    ev: object,
    app: string,
  ) => {
    const r = signed(secret, auth, ev, app)
    return s.post('slack', connId, r.body, r.headers)
  }
  /** Straight into the pipeline, with a body read the test releases by hand. */
  const direct = (
    connId: string,
    secret: string,
    auth: { user_id: string; is_bot: boolean },
    app: string,
    over: Partial<HookRequest> = {},
  ) => {
    const r = signed(secret, auth, { user: 'U0PERSON1' }, app)
    let release: () => void = () => {}
    const gate = new Promise<void>((res) => {
      release = res
    })
    const call = handleHookRequest(s.rt, {
      integration: 'slack',
      connId,
      method: 'POST',
      headers: r.headers,
      url: `http://relay.test/hook/slack/${connId}`,
      ip: '203.0.113.9',
      readBody: async () => {
        await gate
        return new TextEncoder().encode(r.body)
      },
      ...over,
    })
    return { call, release }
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
  return { s, signed, deliver, direct, extra, reasons, kinds }
}

describe('hunt: Slack bot connection moved to another bot app', () => {
  it("learns the NEW app's bot after its Signing Secret is pasted, not the old app's", async () => {
    const { s, deliver, extra, reasons, kinds } = slackRelay()
    const bot = await s.create('slack', { fields: { signing_secret: OLD, identity: 'bot' } })
    await deliver(bot.id, OLD, { user_id: 'U0OLDBOT1', is_bot: true }, { user: 'U0PERSON1' }, 'A0OLDAPP1')
    expect(extra(bot.id)).toMatchObject({ bot_user_id: 'U0OLDBOT1' })
    const res = await s.api('POST', `/api/connections/${bot.id}/credentials`, { fields: { signing_secret: NEW } })
    expect(await res.json()).toMatchObject({ ok: true })
    await deliver(bot.id, OLD, { user_id: 'U0OLDBOT1', is_bot: true }, { user: 'U0PERSON1' }, 'A0OLDAPP1')
    expect(extra(bot.id).bot_user_id).toBeUndefined()
    await deliver(
      bot.id,
      NEW,
      { user_id: 'U0NEWBOT1', is_bot: true },
      { user: 'U0PERSON2', text: 'to the new bot' },
      'A0NEWAPP1',
    )
    expect(extra(bot.id)).toMatchObject({ bot_user_id: 'U0NEWBOT1', bot_app_id: 'A0NEWAPP1' })
    expect(reasons(bot.id).at(-1)).not.toBe('other_bot')
    expect(await kinds()).toContain('slack.bot_dm')
  })
  it('does not learn the old bot when the secret is saved while an old-secret body is still being read', async () => {
    const { s, deliver, direct, extra } = slackRelay()
    const bot = await s.create('slack', { fields: { signing_secret: OLD, identity: 'bot' } })
    // The old bot is already learned, so the connection loaded before the body read looks settled; the save then clears it.
    await deliver(bot.id, OLD, { user_id: 'U0OLDBOT1', is_bot: true }, { user: 'U0PERSON1' }, 'A0OLDAPP1')
    expect(extra(bot.id)).toMatchObject({ bot_user_id: 'U0OLDBOT1' })
    const late = direct(bot.id, OLD, { user_id: 'U0OLDBOT1', is_bot: true }, 'A0OLDAPP1')
    const res = await s.api('POST', `/api/connections/${bot.id}/credentials`, { fields: { signing_secret: NEW } })
    expect(await res.json()).toMatchObject({ ok: true })
    late.release()
    await late.call
    expect(extra(bot.id).bot_user_id).toBeUndefined()
    expect(extra(bot.id).bot_app_id).toBeUndefined()
  })

  // #2044: every signature check of one delivery uses one time, so an event at the edge of Slack's 5 minutes cannot pass the
  // first check and be dropped as an old-secret event by a later one.
  describe('an event at the edge of the 5 minute limit, with time passing between the checks', () => {
    const EDGE_MS = 300_000
    const person = { user: 'U0PERSON1' }
    /** From here on, the clock moves 5 ms after every signature check of the real Slack module. */
    const slowVerify = (s: ReturnType<typeof slackRelay>['s']) => {
      const real = s.rt.module('slack')
      let checks = 0
      vi.spyOn(s.rt, 'module').mockImplementation(() => ({
        ...real,
        verify: (req, conn) => {
          const v = real.verify(req, conn)
          checks++
          s.f.clock.advance(5)
          return v
        },
      }))
      return () => checks
    }

    it('an old-secret event there is still neither learned nor delivered', async () => {
      const { s, signed, extra, reasons, kinds } = slackRelay()
      const bot = await s.create('slack', { fields: { signing_secret: OLD, identity: 'bot' } })
      await s.api('POST', `/api/connections/${bot.id}/credentials`, { fields: { signing_secret: NEW } })
      const r = signed(OLD, { user_id: 'U0OLDBOT1', is_bot: true }, person, 'A0OLDAPP1')
      s.f.clock.advance(EDGE_MS)
      slowVerify(s)
      expect((await s.post('slack', bot.id, r.body, r.headers)).status).toBe(200)
      expect(reasons(bot.id)).toEqual(['old_secret_unlearned'])
      expect(extra(bot.id).bot_user_id).toBeUndefined()
      expect(await kinds()).toEqual([])
    })
  })

  const drain = (limiter: RateLimiter, name: string, key: string, max = 1000) => {
    let n = 0
    while (n < max && limiter.take(name, key).ok) n++
    return n
  }
})
