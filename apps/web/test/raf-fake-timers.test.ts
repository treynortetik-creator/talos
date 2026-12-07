import { expect, it, vi } from 'vitest'

// test/setup-clock.ts: a frame asked for under a fake setInterval must not stop every later frame in the file
it('a frame asked for while setInterval is fake', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  requestAnimationFrame(() => {})
  vi.useRealTimers()
})

it('then a later frame still fires', async () => {
  const fired = await new Promise<boolean>((r) => {
    requestAnimationFrame(() => r(true))
    setTimeout(() => r(false), 500)
  })
  expect(fired).toBe(true)
})
