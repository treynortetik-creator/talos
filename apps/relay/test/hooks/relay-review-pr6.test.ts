import { afterEach, expect, it } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { framesOf, setup } from './harness.ts'

afterEach(() => resetAuthImplementation())

it('a Bearer secret is never stored in plaintext (hooks_inbound.headers)', async () => {
  const s = setup()
  const c = await s.create('generic')
  const res = await s.post('generic', c.id, JSON.stringify({ title: 'hello' }), {
    'content-type': 'application/json',
    authorization: `Bearer ${c.secret}`,
  })
  expect(res.status).toBe(200)
  const rows = s.f.db.prepare('select headers from hooks_inbound').all() as Array<{ headers: string }>
  expect(rows.length).toBe(1)
  expect(rows[0]?.headers).not.toContain(c.secret)
})
it('a failed durable write does not burn the delivery id (the retry is stored)', async () => {
  const s = setup()
  const c = await s.create('generic')
  const crypto = s.f.services.crypto
  const real = crypto.encrypt.bind(crypto)
  let fail = true
  crypto.encrypt = (plain, aad) => {
    if (fail && aad.startsWith('hooks_inbound:')) {
      fail = false
      throw new Error('disk full')
    }
    return real(plain, aad)
  }
  const first = await s.send('generic', c.id, c.secret, { title: 'once' }, { id: 'retry-me' }).catch(() => null)
  expect(first?.status ?? 500).not.toBe(200) // the sender sees a failure and retries
  await s.send('generic', c.id, c.secret, { title: 'once' }, { id: 'retry-me' })
  await s.drain()
  expect(s.events()).toHaveLength(1)
})

it('a worker crash after per-event dedup does not lose the bridge delivery on retry', async () => {
  const s = setup()
  const c = await s.create('generic')
  const bus = s.f.bus as unknown as { toBridge: (...a: unknown[]) => Promise<{ queued: boolean }> }
  const real = bus.toBridge.bind(bus)
  let fail = true
  bus.toBridge = async (...a: unknown[]) => {
    if (fail) {
      fail = false
      throw new Error('socket hiccup')
    }
    return real(...a)
  }
  await s.send('generic', c.id, c.secret, { title: 'must arrive' }, { id: 'w1' })
  await s.drain()
  await s.tick() // retry pass
  expect(framesOf(s.f.bus.toBridgeLog, 'hook.event')).toHaveLength(1)
})
