import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { RateLimiter } from '../../src/auth/limits.ts'
import { handleHookRequest } from '../../src/hooks/ingest.ts'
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

describe('Slack channel chatter does not spend the per-connection rate budget', () => {
  it('a DM after 120 unrelated channel messages in a minute is stored, not 200-and-dropped', async () => {
    const s = setup({
      random: () => 0,
      config: (c) => {
        c.threads.push(WORK_THREAD)
        c.work.thread = 'work'
        c.work.enabled = ['slack']
      },
    })
    const owner = await s.create('slack', { fields: { signing_secret: OLD } })
    const reasons = () =>
      (
        s.f.db.prepare('select reason from hooks_deliveries where conn_id = ? order by at, id').all(owner.id) as Array<{
          reason: string
        }>
      ).map((r) => r.reason)
    const limiter = new RateLimiter(s.f.services.clock)
    const admit = (connId: string, kind?: 'old_secret' | 'drop') => {
      if (kind === 'drop') return limiter.take('hook_drop', connId).ok ? ('ok' as const) : ('conn' as const)
      if (!limiter.take('hook_conn', connId).ok) return 'conn' as const
      return limiter.take('hook', '*').ok ? ('ok' as const) : ('global' as const)
    }
    let n = 0
    const deliver = (ev: object) => {
      n++
      const body = JSON.stringify({
        type: 'event_callback',
        team_id: 'T0EXAMPLE',
        api_app_id: 'A0OWNAPP1',
        event_id: `Ev0C${n}`,
        authorizations: [{ user_id: 'U0OWNER', is_bot: false }],
        event: { type: 'message', channel: 'D0EXAMPLE', channel_type: 'im', text: 'hi', ts: `1761660000.${n}`, ...ev },
      })
      const ts = String(Math.floor(s.f.clock.now() / 1000))
      const bytes = new TextEncoder().encode(body)
      return handleHookRequest(s.rt, {
        integration: 'slack',
        connId: owner.id,
        method: 'POST',
        url: `https://x/hook/slack/${owner.id}`,
        ip: '3.3.3.3',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': ts,
          'x-slack-signature': `v0=${createHmac('sha256', OLD).update(`v0:${ts}:${body}`).digest('hex')}`,
        },
        readBody: async () => bytes,
        admit,
      })
    }
    for (let i = 0; i < 120; i++)
      await deliver({ user: 'U0PERSON1', channel: 'C0BUSY', channel_type: 'channel', text: `chatter ${i}` })
    expect(s.count('hooks_inbound')).toBe(0)
    const res = await deliver({ user: 'U0BOSS01', text: 'urgent: call me' })
    expect(res.status).toBe(200)
    expect(reasons().at(-1)).not.toBe('over_limit')
    await s.drain()
    expect(s.eventBodies().map((e) => (e as { kind: string }).kind)).toEqual(['slack.dm'])
  })
})
