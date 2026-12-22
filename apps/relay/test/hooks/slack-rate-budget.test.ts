import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { resetAuthImplementation, setAuthImplementation } from '../../src/auth/contract.ts'
import { RateLimiter } from '../../src/auth/limits.ts'
import { handleHookRequest } from '../../src/hooks/ingest.ts'
import { createTestAuth } from '../helpers/test-auth.ts'
import { fakeWork, setup } from './harness.ts'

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

describe('dropped events are bounded, and do not use the delivery budget (real route)', () => {
  const work = (c: { threads: unknown[]; work: { thread: string; enabled: string[]; retention?: string } }) => {
    c.threads.push(WORK_THREAD)
    c.work.thread = 'work'
    c.work.enabled = ['slack']
    c.work.retention = 'passthrough'
  }
  it('a flood the pre-filter drops leaves the budget whole, a real event still lands, and the flood is capped', async () => {
    const s = setup({ modules: { slack: fakeWork('slack') }, config: work as never })
    const limiter = new RateLimiter(s.f.clock)
    setAuthImplementation(
      {
        ...createTestAuth(),
        takeRate: (_c, name, key) => limiter.take(name, key ?? '198.51.100.1'),
        giveRate: (_c, name, key) => limiter.give(name, key ?? '198.51.100.1'),
      },
      { test: true },
    )
    const c = await s.create('slack')
    const id = c.id as string
    for (let i = 0; i < 700; i++) {
      const r = await s.send('slack', id, c.secret as string, { skip: true, id: `skip${i}` })
      expect(r.status).toBe(200)
    }
    const rows = (reason: string) =>
      (
        s.f.db.prepare('select count(*) n from hooks_deliveries where conn_id = ? and reason = ?').get(id, reason) as {
          n: number
        }
      ).n
    // Cheap upper limit: 600 a minute are counted in ONE row; the other 100 share one over_limit row.
    expect(rows('prefiltered')).toBe(1)
    expect(
      (
        s.f.db
          .prepare("select sum(received) n from hooks_deliveries where conn_id = ? and reason = 'prefiltered'")
          .get(id) as { n: number }
      ).n,
    ).toBe(600)
    expect(rows('over_limit')).toBe(1)
    // Recent deliveries (last 20 rows) still shows the over_limit row, also after more drops in the next minute.
    s.f.clock.advance(61_000)
    for (let i = 0; i < 30; i++) await s.send('slack', id, c.secret as string, { skip: true, id: `later${i}` })
    expect(rows('prefiltered')).toBe(2)
    const recent = s.f.db
      .prepare('select reason from hooks_deliveries where conn_id = ? order by id desc limit 20')
      .all(id) as Array<{ reason: string }>
    expect(recent.map((r) => r.reason)).toContain('over_limit')
    // The delivery budget (120 a minute) was never touched, so the owner's message is stored.
    const ok = await s.send('slack', id, c.secret as string, { title: 'owner dm', id: 'real1' })
    expect(ok.status).toBe(200)
    await s.drain()
    expect(s.events().length).toBe(1)
    let left = 0
    while (left < 200 && limiter.take('hook_conn', id).ok) left++
    expect(left).toBe(119) // only the one real event was charged
  })
})
