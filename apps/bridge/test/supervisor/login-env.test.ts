// The login environment for thread-session starts (P3d2): read in the background, never blocking the supervisor's queue,
// the last good one kept, a failed read never cached in its place. Fake reader and clock: no shell runs here.
import { describe, expect, it } from 'bun:test'
import { LOGIN_ENV_REFRESH_S, LoginEnvCache, loginShellEnvAsync } from '../../src/supervisor/login-env.ts'

function setup() {
  let t = 1000
  const pending: Array<(v: Record<string, string> | null) => void> = []
  let reads = 0
  const cache = new LoginEnvCache(
    () =>
      new Promise((res) => {
        reads++
        pending.push(res)
      }),
    () => t,
  )
  return {
    cache,
    reads: () => reads,
    answer: async (v: Record<string, string> | null) => {
      const r = pending.shift()
      if (!r) throw new Error('no read in flight')
      r(v)
      await new Promise((x) => setTimeout(x, 0))
    },
    advance: (s: number) => {
      t += s
    },
  }
}

describe('the login environment cache', () => {
  it('a failed read keeps the last good one, and is tried again sooner than a normal refresh', async () => {
    const x = setup()
    x.cache.refreshIfDue()
    await x.answer({ PATH: '/a' })
    x.cache.refreshIfDue()
    expect(x.reads()).toBe(1) // fresh: nothing to do
    x.advance(LOGIN_ENV_REFRESH_S + 1)
    x.cache.refreshIfDue()
    await x.answer(null)
    expect(x.cache.current()).toEqual({ PATH: '/a' })
    x.advance(60)
    x.cache.refreshIfDue()
    expect(x.reads()).toBe(3) // retried well before another LOGIN_ENV_REFRESH_S
    await x.answer({ PATH: '/b' })
    expect(x.cache.current()).toEqual({ PATH: '/b' })
  })
})

describe('the async login shell read', () => {
  it('a profile that leaves something holding stdout does not keep the read open', async () => {
    const t0 = Date.now()
    const env = await loginShellEnvAsync('/bin/sh', { PATH: '/usr/bin:/bin' }, 400, ['-c', '(sleep 5 &) ; exit 0'])
    expect(env).toBeNull()
    expect(Date.now() - t0).toBeLessThan(3000)
  })
})
