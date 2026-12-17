import { afterEach, expect, it } from 'vitest'
import { resetAuthImplementation, setAuthImplementation } from '../../src/auth/contract.ts'
import { RateLimiter } from '../../src/auth/limits.ts'
import { createTestAuth } from '../helpers/test-auth.ts'
import { fakeWork, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

it('a delivery refused by the relay-wide hook limit does not spend its connection budget (Slack events then dropped with 200)', async () => {
  const s = setup({
    modules: { slack: fakeWork('slack') },
    config: (c) => {
      c.threads.push({
        id: 'work',
        name: 'Work',
        icon: 'briefcase',
        kind: 'fixed',
        order: 5,
        notify: 'all',
        archived: false,
        created_at: '2026-10-28T00:00:00.000Z',
      })
      c.work.thread = 'work'
      c.work.enabled = ['slack']
      c.work.retention = 'passthrough'
    },
  })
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
  const { id, secret } = { id: c.id as string, secret: c.secret as string }

  for (let i = 0; i < 600; i++) limiter.take('hook', 'x') // another connection used the relay-wide budget

  for (let i = 0; i < 120; i++) {
    const r = await s.send('slack', id, secret, { title: `ev ${i}`, id: `a${i}` })
    expect(r.status).toBe(429)
  }

  s.f.clock.advance(10_000) // global has ~100 tokens back
  for (let i = 0; i < 30; i++) await s.send('slack', id, secret, { title: `later ${i}`, id: `b${i}` })
  await s.drain()
  const dropped = (
    s.f.db.prepare("select count(*) n from hooks_deliveries where conn_id = ? and reason = 'over_limit'").get(id) as {
      n: number
    }
  ).n
  expect(dropped).toBe(0)
  expect(s.events().length).toBe(30)
})

it('one connection far over its own limit does not use up the relay-wide budget for the others', async () => {
  const s = setup({
    modules: { slack: fakeWork('slack'), linear: fakeWork('linear') },
    config: (c) => {
      c.threads.push({
        id: 'work',
        name: 'Work',
        icon: 'briefcase',
        kind: 'fixed',
        order: 5,
        notify: 'all',
        archived: false,
        created_at: '2026-10-28T00:00:00.000Z',
      })
      c.work.thread = 'work'
      c.work.enabled = ['slack', 'linear']
      c.work.retention = 'passthrough'
    },
  })
  const limiter = new RateLimiter(s.f.clock)
  setAuthImplementation(
    {
      ...createTestAuth(),
      takeRate: (_c, name, key) => limiter.take(name, key ?? '198.51.100.1'),
      giveRate: (_c, name, key) => limiter.give(name, key ?? '198.51.100.1'),
    },
    { test: true },
  )
  const a = await s.create('linear')
  const b = await s.create('slack')
  for (let i = 0; i < 700; i++)
    await s.send('linear', a.id as string, a.secret as string, { title: `n${i}`, id: `n${i}` })
  const r = await s.send('slack', b.id as string, b.secret as string, { title: 'quiet', id: 'q1' })
  expect(r.status).toBe(200)
})
