import { afterEach, expect, it, vi } from 'vitest'
import { resetAuthImplementation } from '../../src/auth/contract.ts'
import { setup } from './harness.ts'

const { REBOUND_HOST, PUBLIC_HOST } = vi.hoisted(() => ({
  REBOUND_HOST: 'rebound-feed.example.com',
  PUBLIC_HOST: 'public-feed.example.com',
}))

vi.mock('node:dns', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns')>()
  const lookup = ((host: string, opts: unknown, cb: (...a: unknown[]) => void) =>
    host === REBOUND_HOST || host === PUBLIC_HOST
      ? cb(null, [{ address: host === REBOUND_HOST ? '127.0.0.1' : '93.184.216.34', family: 4 }])
      : (real.lookup as (...a: unknown[]) => void)(host, opts, cb)) as typeof real.lookup
  return { ...real, default: { ...real, lookup }, lookup }
})

afterEach(() => {
  resetAuthImplementation()
  vi.restoreAllMocks()
})
it('a feed name that resolves to a private address is refused at connect time', async () => {
  const s = setup() // no fetch given: the production wiring
  const c = await s.create('rss', { fields: { feed_url: `http://${REBOUND_HOST}/feed.xml` } })
  await s.tick()
  const state = s.f.db.prepare('select fail_count, last_error from hooks_poll_state where conn_id = ?').get(c.id) as
    | { fail_count: number; last_error: string | null }
    | undefined
  expect(state?.last_error).toMatch(/private host/)
  expect(s.events()).toHaveLength(0)
})
